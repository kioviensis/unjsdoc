import { execFileSync } from "node:child_process";

const packed = JSON.parse(
  execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    encoding: "utf8",
  }),
);
/** @type {string[]} */
const files = packed[0]?.files?.map((/** @type {{ path: string }} */ file) => file.path) ?? [];
const tracked = new Set(
  execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean),
);
const missing = files.filter((path) => !tracked.has(path));

if (missing.length > 0) {
  process.stderr.write(
    `Package contains files absent from Git:\n${missing.map((path) => `- ${path}`).join("\n")}\n`,
  );
  process.exitCode = 1;
} else {
  process.stdout.write(`Package files tracked: ${files.length}\n`);
}
