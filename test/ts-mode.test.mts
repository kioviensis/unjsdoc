import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { applyTsWrites } from "../lib/ts-mode.mts";
import { configEditsFor } from "../lib/jsonc.mts";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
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

function makeFixtureRepo(name: string, prefix: string): string {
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

function gitState(root: string): string {
  return execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
}

function fileHashes(root: string): string {
  return execFileSync(
    "git",
    ["ls-files", "-z"].flatMap((arg) => (arg === "-z" ? [arg] : arg.split("\n"))),
    { cwd: root, encoding: "buffer" },
  )
    .toString()
    .split("\0")
    .filter(Boolean)
    .sort()
    .map((rel) => `${rel}:${fs.readFileSync(path.join(root, rel)).toString("hex").slice(0, 16)}`)
    .join("\n");
}

test("CLI --ts plans a dry run on the bundler fixture", () => {
  const root = makeFixtureRepo("ts-bundler", "tscli");
  const out = runBin(["--ts", "--plan", "src/leaf.js"], root);
  assert.match(out, /READY\s+src\/leaf\.js -> src\/leaf\.ts/);
  assert.match(out, /DRY-RUN\s+no files were touched/);
  assert.match(out, /SCRIPT FLAG probe: references src\/leaf\.js/);
  assert.ok(fs.existsSync(path.join(root, "src", "leaf.js")));
  assert.ok(!fs.existsSync(path.join(root, "src", "leaf.ts")));
});

test("a batch over src blocks the middle module and flags the ESM consumer, dry run changes nothing", () => {
  const root = makeFixtureRepo("ts-bundler", "tsbatch");
  const before = gitState(root);
  const beforeHashes = fileHashes(root);
  const out = runBin(["--ts", "--plan", "src"], root);
  assert.match(out, /FLAGGED\s+src\/consumer\.js/);
  assert.match(out, /esm-syntax: file already uses import or export syntax/);
  assert.match(out, /READY\s+src\/leaf\.js -> src\/leaf\.ts/);
  assert.match(out, /BLOCKED\s+src\/mid\.js \(needs migration first: src\/leaf\.js\)/);
  assert.equal(gitState(root), before);
  assert.equal(fileHashes(root), beforeHashes);
});

test("a destination that already exists is a blocker that --allow-flags cannot waive", () => {
  const root = makeFixtureRepo("ts-bundler", "tsdest");
  fs.writeFileSync(path.join(root, "src", "leaf.ts"), "export {};\n");
  execFileSync("git", ["add", "-A"], { cwd: root });
  const out = runBinAllowFail(["--ts", "--plan", "--allow-flags=destination-exists", "src/leaf.js"], root);
  assert.match(out.stdout, /FLAGGED\s+src\/leaf\.js/);
  assert.match(out.stdout, /destination-exists: src\/leaf\.ts already exists/);
  assert.ok(fs.existsSync(path.join(root, "src", "leaf.js")));
});

test("an include glob that drops the output flags the target and names the covering entry", () => {
  const root = makeFixtureRepo("ts-bundler", "tsglob");
  const tsconfigPath = path.join(root, "tsconfig.json");
  fs.writeFileSync(
    tsconfigPath,
    fs
      .readFileSync(tsconfigPath, "utf8")
      .replace(/"include": \[[^\]]*\]/, `"include": ["src/**/*.js"]`),
  );
  execFileSync("git", ["add", "-A"], { cwd: root });
  const out = runBinAllowFail(["--ts", "--plan", "src/leaf.js"], root);
  assert.equal(out.status, 1);
  assert.match(out.stdout, /FLAGGED\s+src\/leaf\.js/);
  assert.match(
    out.stdout,
    /config-excluded: src\/leaf\.ts is not matched by tsconfig\.json after the rename \(review: src\/\*\*\/\*\.js\)/,
  );
  assert.ok(fs.existsSync(path.join(root, "src", "leaf.js")));
});

test("an include glob without an extension keeps the output in the program without config edits", () => {
  const root = makeFixtureRepo("ts-bundler", "tsglob2");
  const tsconfigPath = path.join(root, "tsconfig.json");
  fs.writeFileSync(
    tsconfigPath,
    fs
      .readFileSync(tsconfigPath, "utf8")
      .replace(/"include": \[[^\]]*\]/, `"include": ["src/**/*"]`),
  );
  execFileSync("git", ["add", "-A"], { cwd: root });
  const out = runBin(["--ts", "--write", "src/leaf.js"], root);
  assert.match(out, /READY\s+src\/leaf\.js -> src\/leaf\.ts/);
  assert.doesNotMatch(out, /TSCONFIG include edits/);
  assert.ok(fs.existsSync(path.join(root, "src", "leaf.ts")));
});

test("unsupported module settings are rejected before planning", () => {
  const root = makeFixtureRepo("ts-bundler", "tscfg");
  const tsconfigPath = path.join(root, "tsconfig.json");
  fs.writeFileSync(
    tsconfigPath,
    fs.readFileSync(tsconfigPath, "utf8").replace('"module": "esnext"', '"module": "commonjs"'),
  );
  const result = runBinAllowFail(["--ts", "--plan", "src/leaf.js"], root);
  assert.equal(result.status, 2);
  assert.match(
    result.stderr,
    /CONFIG\s+--ts needs moduleResolution bundler with an ESM module setting, or module nodenext/,
  );
});

test("a same-stem sibling is flagged because the rename can change which module the bundler loads", () => {
  const root = makeFixtureRepo("ts-bundler", "tsambig");
  fs.writeFileSync(path.join(root, "src", "leaf.jsx"), "export const double = (n) => n * 3;\n");
  execFileSync("git", ["add", "-A"], { cwd: root });
  const out = runBinAllowFail(["--ts", "--plan", "src/leaf.js"], root);
  assert.equal(out.status, 1);
  assert.match(out.stdout, /FLAGGED\s+src\/leaf\.js/);
  assert.match(
    out.stdout,
    /ambiguous-path: leaf\.jsx competes for the same extensionless specifier; the rename can change which module the bundler loads/,
  );
  assert.ok(fs.existsSync(path.join(root, "src", "leaf.js")));
});

test("a .ts consumer that references the renamed file with a .js suffix is reported", () => {
  const root = makeFixtureRepo("ts-bundler", "tscons");
  fs.writeFileSync(
    path.join(root, "src", "app.ts"),
    'import { double } from "./leaf.js";\n\nconsole.log(double(2));\n',
  );
  const tsconfigPath = path.join(root, "tsconfig.json");
  fs.writeFileSync(
    tsconfigPath,
    fs
      .readFileSync(tsconfigPath, "utf8")
      .replace('"src/consumer.js"', '"src/consumer.js", "src/app.ts"'),
  );
  execFileSync("git", ["add", "-A"], { cwd: root });
  const out = runBin(["--ts", "--plan", "src/leaf.js"], root);
  assert.match(out, /READY\s+src\/leaf\.js -> src\/leaf\.ts/);
  assert.match(out, /CONSUMER FLAG src\/app\.ts: explicit-js-reference x1/);
});

test("an exact include entry with a leading ./ is edited in place and keeps its spelling", () => {
  const root = makeFixtureRepo("ts-bundler", "tsdotslash");
  const tsconfigPath = path.join(root, "tsconfig.json");
  fs.writeFileSync(
    tsconfigPath,
    fs
      .readFileSync(tsconfigPath, "utf8")
      .replace(
        /"include": \[[^\]]*\]/,
        '"include": ["./src/leaf.js", "./src/mid.js", "./src/consumer.js"]',
      ),
  );
  execFileSync("git", ["add", "-A"], { cwd: root });
  const out = runBin(["--ts", "--write", "src/leaf.js"], root);
  assert.match(out, /READY\s+src\/leaf\.js -> src\/leaf\.ts/);
  assert.match(out, /\.\/src\/leaf\.js -> \.\/src\/leaf\.ts/);
  const text = fs.readFileSync(tsconfigPath, "utf8");
  assert.ok(text.includes('"./src/leaf.ts"'));
  assert.ok(!text.includes('"./src/leaf.js"'));
  assert.ok(!text.includes('"src/leaf.ts"'));
  assert.ok(fs.existsSync(path.join(root, "src", "leaf.ts")));
});

test("a target the transform rejects is never part of the proof, the writes, or the config edits", () => {
  const root = makeFixtureRepo("ts-bundler", "tsphantom");
  fs.writeFileSync(
    path.join(root, "src", "computed.js"),
    '// @ts-check\n"use strict";\n\nconst spec = "./leaf";\nrequire(spec);\n\nmodule.exports = { n: 1 };\n',
  );
  const tsconfigPath = path.join(root, "tsconfig.json");
  fs.writeFileSync(
    tsconfigPath,
    fs
      .readFileSync(tsconfigPath, "utf8")
      .replace('"src/consumer.js"', '"src/consumer.js", "src/computed.js"'),
  );
  execFileSync("git", ["add", "-A"], { cwd: root });
  const out = runBin(["--ts", "--write", "src/computed.js", "src/leaf.js"], root);
  assert.match(out, /FLAGGED\s+src\/computed\.js/);
  assert.match(out, /computed-require/);
  assert.match(out, /READY\s+src\/leaf\.js -> src\/leaf\.ts/);
  assert.match(out, /WROTE\s+1 file\(s\) renamed to \.ts/);
  assert.ok(!fs.existsSync(path.join(root, "src", "computed.ts")));
  assert.ok(fs.existsSync(path.join(root, "src", "leaf.ts")));
  const text = fs.readFileSync(tsconfigPath, "utf8");
  assert.ok(text.includes('"src/computed.js"'));
  assert.ok(!text.includes('"src/computed.ts"'));
});

test("a conflicted source aborts the whole batch before the first rename", () => {
  const root = makeFixtureRepo("ts-bundler", "tsconflict");
  const leafPath = path.join(root, "src", "leaf.js");
  const leafText = fs.readFileSync(leafPath, "utf8");
  fs.writeFileSync(
    path.join(root, "src", "a.js"),
    '// @ts-check\n"use strict";\n\nmodule.exports = { n: 1 };\n',
  );
  const tsconfigPath = path.join(root, "tsconfig.json");
  fs.writeFileSync(
    tsconfigPath,
    fs
      .readFileSync(tsconfigPath, "utf8")
      .replace('"src/consumer.js"', '"src/consumer.js", "src/a.js"'),
  );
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
    // the merge is expected to conflict on src/leaf.js
  }
  fs.writeFileSync(leafPath, leafText);
  const unmerged = execFileSync("git", ["ls-files", "-u", "--", "src/leaf.js"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.notEqual(unmerged.trim(), "");
  assert.match(
    execFileSync("git", ["ls-files", "--", "src/leaf.js"], { cwd: root, encoding: "utf8" }),
    /src\/leaf\.js/,
  );

  const result = runBinAllowFail(["--ts", "--write", "src/a.js", "src/leaf.js"], root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /preflight failed: move src\/leaf\.js src\/leaf\.ts: unmerged; resolve the conflict first/);
  assert.ok(fs.existsSync(path.join(root, "src", "a.js")));
  assert.ok(!fs.existsSync(path.join(root, "src", "a.ts")));
  assert.ok(fs.existsSync(path.join(root, "src", "leaf.js")));
  assert.ok(!fs.existsSync(path.join(root, "src", "leaf.ts")));
  const text = fs.readFileSync(tsconfigPath, "utf8");
  assert.ok(text.includes('"src/a.js"'));
  assert.ok(!text.includes('"src/a.ts"'));
});

test("--allow-flags=residual-typing waives the proof failure and reports READY\\*", () => {
  const root = makeFixtureRepo("ts-bundler", "tswaive");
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
  const out = runBin(["--ts", "--write", "--allow-flags=residual-typing", "src/cb.js"], root);
  assert.match(out, /READY\*\s+src\/cb\.js \(allowed flags: residual-typing\)/);
  assert.match(out, /WROTE\s+1 file\(s\) renamed to \.ts/);
  assert.ok(fs.existsSync(path.join(root, "src", "cb.ts")));
});

test("a symlinked source is refused before any move and the victim survives", () => {
  const victimDir = path.join(
    repoRoot,
    ".tmp",
    `tsvictim-${process.pid}-${Math.random().toString(36).slice(2)}`,
  );
  fs.mkdirSync(victimDir, { recursive: true });
  const victimPath = path.join(victimDir, "leaf.js");
  const victimText = `// @ts-check
"use strict";

/**
 * @param {number} n
 * @returns {number}
 */
function double(n) { return n * 2; }

module.exports = { double };
`;
  fs.writeFileSync(victimPath, victimText);
  const root = makeFixtureRepo("ts-bundler", "tssym");
  const linkPath = path.join(root, "src", "leaf-link.js");
  fs.symlinkSync(path.relative(path.dirname(linkPath), victimPath), linkPath);
  const tsconfigPath = path.join(root, "tsconfig.json");
  fs.writeFileSync(
    tsconfigPath,
    fs
      .readFileSync(tsconfigPath, "utf8")
      .replace('"src/leaf.js"', '"src/leaf.js", "src/leaf-link.js"'),
  );
  execFileSync("git", ["add", "-A"], { cwd: root });
  const result = runBinAllowFail(["--ts", "--write", "src/leaf-link.js"], root);
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /preflight failed: src\/leaf-link\.js is a symlink; refusing to follow it/,
  );
  assert.equal(fs.readFileSync(victimPath, "utf8"), victimText);
  assert.ok(fs.existsSync(linkPath));
  assert.ok(!fs.existsSync(path.join(root, "src", "leaf-link.ts")));
});

test("a config whose include lives in an extended base stays covered without config edits", () => {
  const root = makeFixtureRepo("ts-bundler", "tsextends");
  fs.writeFileSync(
    path.join(root, "base.json"),
    JSON.stringify({
      compilerOptions: {
        allowJs: true,
        checkJs: true,
        strict: true,
        noEmit: true,
        module: "esnext",
        moduleResolution: "bundler",
        types: ["node"],
      },
      include: ["src/**/*"],
    }),
  );
  fs.writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify({ extends: "./base.json" }));
  const out = runBin(["--ts", "--plan", "src/leaf.js"], root);
  assert.match(out, /READY\s+src\/leaf\.js -> src\/leaf\.ts/);
  assert.ok(!out.includes("config-excluded"));
  assert.ok(!out.includes("TSCONFIG include edits"));
});

test("a consumer outside the checked program is still flagged", () => {
  const root = makeFixtureRepo("ts-bundler", "tsoutside");
  fs.mkdirSync(path.join(root, "outside"));
  fs.writeFileSync(
    path.join(root, "outside", "consumer.js"),
    `"use strict";\nconst { double } = require("../src/leaf.js");\nconsole.log(double(1));\n`,
  );
  const out = runBin(["--ts", "--plan", "src/leaf.js"], root);
  assert.match(out, /CONSUMER FLAG outside\/consumer\.js: explicit-js-reference x1/);
});

test("the block comment spelling of ts-nocheck is ignored because typescript ignores it too", () => {
  const root = makeFixtureRepo("ts-bundler", "tsnocheck1");
  const leafPath = path.join(root, "src", "leaf.js");
  fs.writeFileSync(
    leafPath,
    `/** @ts-nocheck */\n${fs.readFileSync(leafPath, "utf8")}`,
  );
  const out = runBin(["--ts", "--plan", "src/leaf.js"], root);
  assert.match(out, /READY\s+src\/leaf\.js -> src\/leaf\.ts/);
  assert.ok(!out.includes("ts-nocheck"));
});

test("the line comment spelling of ts-nocheck still flags", () => {
  const root = makeFixtureRepo("ts-bundler", "tsnocheck2");
  const leafPath = path.join(root, "src", "leaf.js");
  fs.writeFileSync(
    leafPath,
    `// @ts-nocheck\n${fs.readFileSync(leafPath, "utf8")}`,
  );
  const { stdout } = runBinAllowFail(["--ts", "--plan", "src/leaf.js"], root);
  assert.match(stdout, /ts-nocheck/);
  assert.equal(stdout.match(/READY\s+src\/leaf\.js/)?.[0] ?? "", "");
});

test("a package.json with comments reports a config diagnostic instead of crashing", () => {
  const root = makeFixtureRepo("ts-bundler", "tspkg");
  fs.writeFileSync(
    path.join(root, "package.json"),
    `{\n  // tooling scripts\n  "name": "ts-bundler",\n  "private": true,\n  "scripts": { "verify": "node src/leaf.js" }\n}\n`,
  );
  const { status, stderr } = runBinAllowFail(["--ts", "--plan", "src/leaf.js"], root);
  assert.equal(status, 2);
  assert.match(stderr, /CONFIG\s+package\.json is not valid JSON/);
  assert.ok(!stderr.includes("SyntaxError"));
  assert.ok(!stderr.includes("at buildTsPlan"));
});

test("a require that escapes the repository root is external and never blocks", () => {
  const root = makeFixtureRepo("ts-bundler", "tsescape");
  const outsideDep = path.join(path.dirname(root), "outside-dep.js");
  fs.writeFileSync(outsideDep, `"use strict";\nmodule.exports = {};\n`);
  const leafPath = path.join(root, "src", "leaf.js");
  fs.writeFileSync(
    leafPath,
    `"use strict";\nconst esc = require("../../outside-dep.js");\n${fs.readFileSync(leafPath, "utf8")}`,
  );
  const out = runBin(["--ts", "--plan", "src/leaf.js"], root);
  assert.match(out, /READY\s+src\/leaf\.js -> src\/leaf\.ts/);
  fs.rmSync(outsideDep, { force: true });
});

test("a solution-style tsconfig reports what is actually unsupported", () => {
  const root = makeFixtureRepo("ts-bundler", "tssolution");
  fs.writeFileSync(
    path.join(root, "tsconfig.json"),
    JSON.stringify({ files: [], references: [{ path: "./tsconfig.src.json" }] }),
  );
  const { status, stderr } = runBinAllowFail(["--ts", "--plan", "src/leaf.js"], root);
  assert.equal(status, 2);
  assert.match(stderr, /solution-style \(files: \[\] plus references\)/);
  assert.ok(!stderr.includes("allowJs must be enabled"));
  assert.ok(!stderr.includes("includes no source files"));
});

test("a failed batch proof still accepts clean candidates and flags only the residue", () => {
  const root = makeFixtureRepo("ts-bundler", "tsskip");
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
    fs.readFileSync(tsconfigPath, "utf8").replace('"src/consumer.js"', '"src/consumer.js", "src/cb.js"'),
  );
  execFileSync("git", ["add", "-A"], { cwd: root });

  const result = runBinAllowFail(["--ts", "--plan", "src"], root);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /READY\s+src\/leaf\.js -> src\/leaf\.ts/);
  assert.match(result.stdout, /BLOCKED\s+src\/mid\.js \(needs migration first: src\/leaf\.js\)/);
  assert.match(result.stdout, /FLAGGED\s+src\/cb\.js/);
  assert.match(result.stdout, /residual-typing: src\/cb\.ts:12:33 TS2304 Cannot find name 'LeafCb'\./);
});

test("a failed batch proof re-proves every candidate alone even when the errors sit on candidate files", () => {
  const root = makeFixtureRepo("ts-bundler", "skipcross");
  fs.writeFileSync(
    path.join(root, "tsconfig.json"),
    `{
  "compilerOptions": {
    "allowJs": true,
    "checkJs": true,
    "strict": true,
    "noEmit": true,
    "module": "esnext",
    "moduleResolution": "bundler",
    "types": ["node"],
    "paths": { "~z": ["./src/z"] }
  },
  "include": ["src/a.js", "src/z.js"]
}`,
  );
  fs.writeFileSync(path.join(root, "src", "a.js"), `/** @type {import("~z").T} */\nlet x = "s";\n`);
  fs.writeFileSync(
    path.join(root, "src", "z.js"),
    `/** @typedef {string} T */\nmodule.exports = {};\n`,
  );
  const { stdout } = runBinAllowFail(["--ts", "--plan", "src/a.js", "src/z.js"], root);
  assert.match(stdout, /READY\s+src\/a\.js -> src\/a\.ts/);
  assert.match(stdout, /FLAGGED\s+src\/z\.js/);
  assert.match(stdout, /residual-typing: src\/a\.ts:\d+:\d+ TS2694/);
});

test("the triple-slash spelling of ts-nocheck still flags", () => {
  const root = makeFixtureRepo("ts-bundler", "tsnocheck3");
  const leafPath = path.join(root, "src", "leaf.js");
  fs.writeFileSync(leafPath, `///@ts-nocheck\n${fs.readFileSync(leafPath, "utf8")}`);
  const { stdout } = runBinAllowFail(["--ts", "--plan", "src/leaf.js"], root);
  assert.match(stdout, /ts-nocheck/);
});

test("extended configs trust the proof: a rename the base include drops is flagged", () => {
  const root = makeFixtureRepo("ts-bundler", "tsextends");
  const configPath = path.join(root, "tsconfig.json");
  const configText = fs.readFileSync(configPath, "utf8");
  const parsed = JSON.parse(configText);
  delete parsed.include;
  fs.writeFileSync(
    path.join(root, "tsconfig.base.json"),
    JSON.stringify({ include: ["src/leaf.js", "src/mid.js", "src/consumer.js"] }, null, 2),
  );
  fs.writeFileSync(
    configPath,
    JSON.stringify({ ...parsed, extends: "./tsconfig.base.json" }, null, 2),
  );
  const { status, stdout } = runBinAllowFail(["--ts", "--plan", "src/leaf.js"], root);
  assert.equal(status, 1);
  assert.match(stdout, /FLAGGED\s+src\/leaf\.js/);
  assert.match(stdout, /config-excluded/);
  assert.match(stdout, /dropped it/);
});

test("--ts json reports the mode, the plan, and applied config edits", () => {
  const root = makeFixtureRepo("ts-bundler", "tsjson");
  const { status, stdout } = runBinAllowFail(
    ["--ts", "--format", "json", "--plan", "src/leaf.js"],
    root,
  );
  assert.equal(status, 0);
  const report = JSON.parse(stdout);
  assert.equal(report.mode, "ts");
  assert.equal(report.dryRun, true);
  assert.equal(report.targets.length, 1);
  assert.equal(report.targets[0].file, "src/leaf.js");
  assert.equal(report.targets[0].to, "src/leaf.ts");
  assert.deepEqual(report.targets[0].blockedBy, []);
  assert.equal(report.tsconfigEdits.length, 1);
  assert.deepEqual(report.tsconfigEdits[0], {
    from: "src/leaf.js",
    to: "src/leaf.ts",
    applied: true,
  });
  assert.deepEqual(report.consumerRewrites, []);
  assert.deepEqual(report.packageJsonEdits, []);
  assert.deepEqual(report.scriptFlags, [{ key: "probe", reference: "src/leaf.js" }]);
  assert.deepEqual(report.configErrors, []);
  assert.deepEqual(report.written, []);
  assert.deepEqual(report.summary, { targets: 1, ready: 1, blocked: 0, flagged: 0 });
});

test("configEditsFor matches case-variant entries when the file system does", () => {
  const root = makeFixtureRepo("ts-bundler", "tscase");
  const configPath = path.join(root, "tsconfig.json");
  const configText = fs
    .readFileSync(configPath, "utf8")
    .replace('"src/leaf.js"', '"SRC/Leaf.js"');
  fs.writeFileSync(configPath, configText);
  if (!fs.existsSync(path.join(root, "SRC", "Leaf.js"))) return;
  const edits = configEditsFor(root, configText, "src/leaf.js", ".ts");
  assert.deepEqual(
    edits.map((e) => e.from),
    ["SRC/Leaf.js"],
  );
  assert.deepEqual(
    edits.map((e) => e.to),
    ["SRC/Leaf.ts"],
  );
});

test("applyTsWrites refuses to splice a tsconfig that changed since the plan was built", () => {
  const root = makeFixtureRepo("ts-bundler", "tsstale");
  const configPath = path.join(root, "tsconfig.json");
  const configText = fs.readFileSync(configPath, "utf8");
  const edits = configEditsFor(root, configText, "src/leaf.js", ".ts");
  fs.writeFileSync(configPath, configText.replace('"src/leaf.js"', '"src/zzz.js"'));
  const write = {
    from: path.join(root, "src", "leaf.js"),
    to: path.join(root, "src", "leaf.ts"),
    newText: "export {};\n",
  };
  assert.throws(
    () => applyTsWrites({ root, writes: [write], configEdits: edits }),
    /changed since the plan was built/,
  );
  assert.ok(fs.existsSync(write.from));
});

test("the tsconfig header prints once per run", () => {
  const root = makeFixtureRepo("ts-bundler", "tsheader1");
  const { stdout } = runBinAllowFail(["--ts", "--plan", "src"], root);
  const headers = stdout.match(/TSCONFIG include edits:/g) ?? [];
  assert.equal(headers.length, 1);
  const editLines = stdout.match(/  src\/\w+\.js -> src\/\w+\.ts/g) ?? [];
  assert.ok(editLines.length >= 2);
});

test("--ts staging covers the renamed pair and the config", () => {
  const root = makeFixtureRepo("ts-bundler", "tsstage");
  execFileSync(
    "git",
    ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "base"],
    { cwd: root },
  );
  runBin(["--ts", "--write", "src/leaf.js"], root);
  const status = execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
  assert.match(status, /^D {2}src\/leaf\.js$/m);
  assert.match(status, /^A {2}src\/leaf\.ts$/m);
  assert.match(status, /^M {2}tsconfig\.json$/m);
});
