import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const binPath = path.join(repoRoot, "bin", "unjsdoc.mts");

/** @param {string[]} args @param {string} cwd @returns {string} */
function runBin(args, cwd) {
  return execFileSync(process.execPath, [binPath, ...args], { cwd, encoding: "utf8" });
}

/** @param {string[]} args @param {string} cwd @returns {{ status: number, stdout: string, stderr: string }} */
function runBinAllowFail(args, cwd) {
  try {
    const stdout = execFileSync(process.execPath, [binPath, ...args], {
      cwd,
      encoding: "utf8",
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    const failure = /** @type {{ status?: number, stdout?: string, stderr?: string }} */ (err);
    return {
      status: failure.status ?? 1,
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? "",
    };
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
function gitState(root) {
  return execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
}

/** @param {string} root @returns {string} */
function fileHashes(root) {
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
  const out = runBin(["--ts", "--plan", "--allow-flags=destination-exists", "src/leaf.js"], root);
  assert.match(out, /FLAGGED\s+src\/leaf\.js/);
  assert.match(out, /destination-exists: src\/leaf\.ts already exists/);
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
  const out = runBin(["--ts", "--plan", "src/leaf.js"], root);
  assert.match(out, /FLAGGED\s+src\/leaf\.js/);
  assert.match(
    out,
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
  const out = runBin(["--ts", "--plan", "src/leaf.js"], root);
  assert.match(out, /FLAGGED\s+src\/leaf\.js/);
  assert.match(
    out,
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
    execFileSync("git", ["merge", "other"], { cwd: root, stdio: "ignore" });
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
  assert.match(result.stderr, /preflight failed: git mv src\/leaf\.js src\/leaf\.ts/);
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
