import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_MODE_KINDS,
  TS_ONLY_FLAG_KINDS,
  DEFAULT_MODE_UNWAIVABLE_KINDS,
  TS_MODE_BLOCKING_KINDS,
  TS_MODE_REPORT_ONLY_KINDS,
} from "../lib/flag-kinds.mts";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const design = fs.readFileSync(path.join(repoRoot, "docs", "DESIGN.md"), "utf8");

function catalogIds(section: string): Set<string> {
  const start = design.indexOf(`### ${section}`);
  assert.ok(start !== -1, `DESIGN.md lacks the ${section} catalog section`);
  let end = design.indexOf("### ", start + 1);
  if (end === -1) end = design.length;
  const ids = new Set<string>();
  for (const match of design.slice(start, end).matchAll(/^\| `([a-z-]+)`/gm)) ids.add(match[1]);
  return ids;
}

test("the default-mode catalog matches the printed flag ids exactly", () => {
  assert.deepEqual([...catalogIds("Default mode (`.mts`)")].sort(), [...DEFAULT_MODE_KINDS].sort());
});

test("the ts-mode catalog matches the printed flag ids exactly", () => {
  assert.deepEqual([...catalogIds("`--ts` mode additions")].sort(), [...TS_ONLY_FLAG_KINDS].sort());
});

test("unwaivable kinds are marked in the catalog", () => {
  for (const kind of [...DEFAULT_MODE_UNWAIVABLE_KINDS, ...TS_MODE_BLOCKING_KINDS])
    assert.ok(design.includes(`\`${kind}\` (unwaivable)`), kind);
  for (const kind of TS_MODE_REPORT_ONLY_KINDS)
    assert.ok(design.includes(`\`${kind}\` (report only)`), kind);
});

test("the readme points at the canonical catalog and probe tables instead of duplicating them", () => {
  const readme = fs.readFileSync(path.join(repoRoot, "README.md"), "utf8");
  assert.ok(readme.includes("docs/DESIGN.md#flag-catalog"));
  assert.ok(readme.includes("docs/DESIGN.md#probe-tables"));
  assert.ok(readme.includes("npx unjsdoc --plan"));
});
