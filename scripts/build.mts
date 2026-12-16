import { stripTypeScriptTypes } from "node:module";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const libFiles = fs
  .readdirSync(path.join(root, "lib"))
  .filter((name) => name.endsWith(".mts"))
  .map((name) => `lib/${name}`);
const entries = ["bin/unjsdoc.mts", ...libFiles];
const sourceSet = new Set(entries.map((entry) => path.join(root, entry)));
const dist = path.join(root, "dist");
fs.rmSync(dist, { recursive: true, force: true });

for (const entry of entries) {
  const sourceText = fs.readFileSync(path.join(root, entry), "utf8");
  const stripped = stripTypeScriptTypes(sourceText, { mode: "strip" });
  const newText = stripped.replace(/(from\s+)(["'])(\.[^"']*\.mts)\2/g, (whole, pre, quote, spec) => {
    const resolved = path.resolve(path.dirname(path.join(root, entry)), spec);
    return sourceSet.has(resolved) ? `${pre}${quote}${spec.replace(/\.mts$/, ".mjs")}${quote}` : whole;
  });
  const dest = path.join(dist, entry.replace(/\.mts$/, ".mjs"));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, newText);
}

console.log(`dist: ${entries.length} files stripped to plain .mjs in ${path.relative(root, dist)}/`);