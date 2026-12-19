import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const binPath = path.join(repoRoot, "bin", "unjsdoc.mts");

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

function makeTsRepo(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.cpSync(path.join(repoRoot, "examples", "ts-bundler"), root, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync(
    "git",
    ["-c", "user.email=t@example.com", "-c", "user.name=t", "add", "-A"],
    { cwd: root },
  );
  execFileSync(
    "git",
    ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "base"],
    { cwd: root },
  );
  return root;
}

function makeMiniRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "unjsdoc-cli-"));
  fs.mkdirSync(path.join(root, "lib"));
  fs.writeFileSync(
    path.join(root, "lib", "leaf.js"),
    `"use strict";
/**
 * @param {number} n
 * @returns {number}
 */
function double(n) { return n * 2; }
module.exports = { double };
`,
  );
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "mini", type: "commonjs" }, null, 2),
  );
  fs.writeFileSync(
    path.join(root, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: { allowJs: true, checkJs: true, noEmit: true },
        include: ["lib/**/*"],
      },
      null,
      2,
    ),
  );
  return root;
}

test("--version prints the package version", () => {
  const root = makeMiniRepo();
  const { status, stdout } = runBinAllowFail(["--version"], root);
  assert.equal(status, 0);
  assert.match(stdout, /^\d+\.\d+\.\d+/);
});

test("--allow-flags rejects a following option token instead of swallowing it", () => {
  const root = makeMiniRepo();
  const { status, stderr } = runBinAllowFail(["--allow-flags", "--write", "lib"], root);
  assert.equal(status, 2);
  assert.match(stderr, /--allow-flags needs a comma-separated kind list/);
  assert.ok(!fs.existsSync(path.join(root, "lib", "leaf.mts")));
});

test("--allow-flags rejects unknown ids and lists the valid kinds", () => {
  const root = makeMiniRepo();
  const { status, stderr } = runBinAllowFail(["--allow-flags=no-such-kind", "lib"], root);
  assert.equal(status, 2);
  assert.match(stderr, /unknown flag kind: no-such-kind/);
  assert.match(stderr, /valid kinds: .*lazy-require/);
});

test("--allow-flags warns that unwaivable kinds still block", () => {
  const root = makeMiniRepo();
  fs.writeFileSync(
    path.join(root, "lib", "leaf.js"),
    `"use strict";\nmodule.exports = { double };\nfunction double(n) { return n * 2; }\n`,
  );
  const { status, stderr } = runBinAllowFail(["--allow-flags=splice-overlap", "lib"], root);
  assert.equal(status, 1);
  assert.match(stderr, /warning: splice-overlap cannot be waived, it still blocks its target/);
});

test("--plan and --write are mutually exclusive", () => {
  const root = makeMiniRepo();
  const { status, stderr } = runBinAllowFail(["--plan", "--write", "lib"], root);
  assert.equal(status, 2);
  assert.match(stderr, /--plan and --write are mutually exclusive/);
});

test("--format json serializes the default-mode plan", () => {
  const root = makeMiniRepo();
  const { status, stdout } = runBinAllowFail(["--format", "json", "--plan", "lib"], root);
  assert.equal(status, 0);
  const report = JSON.parse(stdout) as {
    mode: string;
    dryRun: boolean;
    summary: { targets: number; ready: number };
  };
  assert.equal(report.mode, "mts");
  assert.equal(report.dryRun, true);
  assert.equal(report.summary.ready, 1);
});

test("--format json serializes flag details and locations", () => {
  const root = makeMiniRepo();
  fs.writeFileSync(
    path.join(root, "lib", "leaf.js"),
    `"use strict";\n/** @enum {string} */\nconst MODE = Object.freeze({ a: "a" });\nmodule.exports = { MODE };\n`,
  );
  const { status, stdout } = runBinAllowFail(["--format", "json", "--plan", "lib"], root);
  assert.equal(status, 1);
  const report = JSON.parse(stdout) as {
    targets: { status: string; flags: { kind: string; at?: number }[] }[];
  };
  assert.equal(report.targets[0].status, "flagged");
  assert.equal(report.targets[0].flags[0].kind, "enum");
  assert.equal(typeof report.targets[0].flags[0].at, "number");
});

test("single-dash tokens are usage errors, not target paths", () => {
  const root = makeMiniRepo();
  const { status, stderr } = runBinAllowFail(["-x", "lib"], root);
  assert.equal(status, 2);
  assert.match(stderr, /unknown option: -x/);
});

test("--format rejects unknown values", () => {
  const root = makeMiniRepo();
  const { status, stderr } = runBinAllowFail(["--format", "yaml", "--plan", "lib"], root);
  assert.equal(status, 2);
  assert.match(stderr, /--format accepts text or json/);
});

test("control characters from repository content never reach the report", () => {
  const root = makeMiniRepo();
  fs.writeFileSync(
    path.join(root, "lib", "leaf.js"),
    `"use strict";\nconst dep = require("\x1Bbad\x07" + suffix);\nmodule.exports = { dep };\n`,
  );
  const { stdout } = runBinAllowFail(["--plan", "lib"], root);
  assert.ok(!stdout.includes("\x1B"));
  assert.ok(!stdout.includes("\x07"));
  assert.match(stdout, /computed-require/);
  const jsonRun = runBinAllowFail(["--format", "json", "--plan", "lib"], root);
  const report = JSON.parse(jsonRun.stdout) as {
    targets: { flags: { kind: string; detail?: string }[] }[];
  };
  assert.equal(report.targets[0].flags[0].kind, "computed-require");
  assert.ok((report.targets[0].flags[0].detail ?? "").includes("\x1B"));
});

test("an all-flagged plan exits non-zero and a missing root exits 2", () => {
  const root = makeMiniRepo();
  fs.writeFileSync(
    path.join(root, "lib", "leaf.js"),
    `"use strict";\n/** @enum {string} */\nconst MODE = Object.freeze({ a: "a" });\nmodule.exports = { MODE };\n`,
  );
  const flagged = runBinAllowFail(["--plan", "lib"], root);
  assert.equal(flagged.status, 1);
  assert.match(flagged.stdout, /FLAGGED\s+lib\/leaf\.js/);

  const noArgs = runBinAllowFail([], root);
  assert.equal(noArgs.status, 2);

  const unknown = runBinAllowFail(["--frobnicate", "lib"], root);
  assert.equal(unknown.status, 2);

  const noRoot = fs.mkdtempSync(path.join(os.tmpdir(), "unjsdoc-noroot-"));
  const missingRoot = runBinAllowFail(["--plan", "lib"], noRoot);
  assert.equal(missingRoot.status, 2);
  assert.match(missingRoot.stderr, /run from the repository root/);
});
test("flagged output points at the flag catalog", () => {
  const root = makeMiniRepo();
  fs.writeFileSync(
    path.join(root, "lib", "leaf.js"),
    `"use strict";\n/** @enum {string} */\nconst MODE = Object.freeze({ a: "a" });\nmodule.exports = { MODE };\n`,
  );
  const { stdout } = runBinAllowFail(["--plan", "lib"], root);
  assert.match(stdout, /- enum/);
  assert.match(stdout, /flag catalog: docs\/DESIGN\.md#flag-catalog/);
});

test("allowing a report-only kind warns that it changes nothing", () => {
  const root = makeTsRepo("unjsdoc-ts-reportonly-");
  const result = runBinAllowFail(
    ["--ts", "--plan", "--allow-flags=explicit-js-reference", "src/leaf.js"],
    root,
  );
  assert.match(
    result.stderr,
    /warning: explicit-js-reference is report-only; allowing it changes nothing/,
  );
});

test("json output is emitted on config errors and apply failures", () => {
  const brokenRoot = makeMiniRepo();
  fs.writeFileSync(
    path.join(brokenRoot, "tsconfig.json"),
    '{ "include": ["lib/**/*", "scripts/**/*", "test/**/*"] }',
  );
  fs.writeFileSync(path.join(brokenRoot, "package.json"), "{ not json");
  const configResult = runBinAllowFail(["--format", "json", "--plan", "lib/leaf.js"], brokenRoot);
  assert.equal(configResult.status, 2);
  const configReport = JSON.parse(configResult.stdout);
  assert.ok(configReport.configErrors.length >= 1);

  const applyRoot = makeMiniRepo();
  fs.writeFileSync(path.join(applyRoot, "lib", "leaf.mts"), "export {}\n");
  const applyResult = runBinAllowFail(["--format", "json", "--write", "lib/leaf.js"], applyRoot);
  assert.equal(applyResult.status, 1);
  const applyReport = JSON.parse(applyResult.stdout);
  assert.equal(applyReport.targets.length, 1);
});

test("the default-mode json report pins the whole contract", () => {
  const root = makeMiniRepo();
  fs.writeFileSync(
    path.join(root, "lib", "mid.js"),
    `"use strict";\n\nconst { double } = require("./leaf");\n\ndouble(2);\nmodule.exports = {};\n`,
  );
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify(
      { name: "mini", type: "commonjs", scripts: { start: "node lib/leaf.js" } },
      null,
      2,
    ),
  );
  const { status, stdout } = runBinAllowFail(["--format", "json", "--plan", "lib/leaf.js"], root);
  assert.equal(status, 0);
  const report = JSON.parse(stdout);
  assert.equal(report.mode, "mts");
  assert.equal(report.dryRun, true);
  assert.equal(report.targets.length, 1);
  assert.equal(report.targets[0].file, "lib/leaf.js");
  assert.equal(report.targets[0].to, "lib/leaf.mts");
  assert.equal(report.targets[0].status, "ready");
  assert.deepEqual(report.targets[0].blockedBy, []);
  assert.deepEqual(report.targets[0].allowedKinds, []);
  assert.deepEqual(report.targets[0].flags, []);
  assert.deepEqual(report.consumerRewrites, [
    { file: "lib/mid.js", spec: "./leaf", newSpec: "./leaf.mts", applied: true },
  ]);
  assert.deepEqual(report.consumerFlags, []);
  assert.deepEqual(report.packageJsonEdits, [
    {
      key: "start",
      from: "node lib/leaf.js",
      to: "node lib/leaf.mts",
      applied: true,
    },
  ]);
  assert.deepEqual(report.tsconfigEdits, []);
  assert.deepEqual(report.scriptFlags, []);
  assert.deepEqual(report.missing, []);
  assert.deepEqual(report.outOfScope, []);
  assert.deepEqual(report.baselineDiagnostics, []);
  assert.deepEqual(report.configErrors, []);
  assert.deepEqual(report.summary, { targets: 1, ready: 1, blocked: 0, flagged: 0 });
  assert.deepEqual(report.written, []);
});
