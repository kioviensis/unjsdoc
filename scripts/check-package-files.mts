import { execFileSync } from "node:child_process";

const packed = JSON.parse(
  execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    encoding: "utf8",
  }),
);

const files: string[] = packed[0]?.files?.map((file: { path: string }) => file.path) ?? [];
const tracked = new Set(
  execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean),
);
const missing = files.filter((file) => !tracked.has(file) && !file.startsWith("dist/"));
const hasBin = files.includes("dist/bin/unjsdoc.mjs");

if (missing.length > 0 || !hasBin) {
  process.stderr.write(
    [
      "Package check failed:",
      ...missing.map((file) => `- not tracked and not dist: ${file}`),
      ...(hasBin ? [] : ["- dist/bin/unjsdoc.mjs missing (run npm run build)"]),
    ]
      .join("\n") + "\n",
  );
  process.exitCode = 1;
} else {
  process.stdout.write(`Package files tracked or built: ${files.length}\n`);
}
