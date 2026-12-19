import fs from "node:fs";
import path from "node:path";
import {
  configEditsFor,
  configListEntries,
  parseJsoncFile,
  rootOwnsNoListEntries,
  scriptValueSpans,
} from "./jsonc.mts";
import { includeMatcher, isInsideRoot, replaceScriptPath, toComparePath } from "./paths.mts";

const REQUIRE_SITE_RE = /(?<![.\w$])require\s*\(\s*(["'])([^"'\n]+)\1\s*\)/g;
const REQUIRE_ANY_RE = /(?<![.\w$])require\s*\(/g;

export type ExternalSpec = { external: true; unresolved: false; file: null; spec: string };
export type UnresolvedSpec = { external: false; unresolved: true; file: null; spec: string };
export type ResolvedFileSpec = { external: false; unresolved: false; file: string; spec: string };

/** Result of resolving a require specifier: an external package, an in-repository file, or a specifier that resolves to nothing. */
export type ResolvedSpec = ExternalSpec | UnresolvedSpec | ResolvedFileSpec;

export interface RequireSite {
  start: number;
  end: number;
  spec: string;
  quote: string;
  raw: string;
}

export interface Target {
  file: string;
  deps: string[];
  blockedBy: string[];
  unresolvedSpecs: string[];
  unresolvedCount: number;
  renameMap: Record<string, string>;
  configFlags: { kind: string; detail: string }[];
}

export interface ConsumerRewrite {
  file: string;
  start: number;
  end: number;
  oldRaw: string;
  newRaw: string;
  spec: string;
  newSpec: string;
  targetFrom: string;
}

export interface ConsumerFlag {
  file: string;
  kind: string;
  count: number;
}

export interface PackageJsonReplacement {
  targetFrom: string;
  fromRel: string;
  toRel: string;
}

export interface PackageJsonEdit {
  key: string;
  start: number;
  end: number;
  from: string;
  to: string;
  raw: string;
  replacements: PackageJsonReplacement[];
}

export interface TsconfigEdit {
  start: number;
  end: number;
  from: string;
  to: string;
  raw: string;
  targetFrom: string;
}

export interface Plan {
  root: string;
  scope: string[];
  targets: Target[];
  renamedFiles: Map<string, string>;
  consumerRewrites: ConsumerRewrite[];
  consumerFlags: ConsumerFlag[];
  packageJsonEdits: PackageJsonEdit[];
  tsconfigEdits: TsconfigEdit[];
  configErrors: string[];
  missing: string[];
  outOfScope: string[];
}

export function scopeFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (abs: string, excludedDirs: Set<string>) => {
    visited.add(fs.realpathSync(abs));
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const full = path.join(abs, entry.name);
      let isFile = entry.isFile();
      let isDir = entry.isDirectory();
      if (entry.isSymbolicLink()) {
        let st = null;
        try {
          st = fs.statSync(full);
        } catch {
          continue;
        }
        isFile = st.isFile();
        isDir = st.isDirectory();
        if (isDir) {
          const real = fs.realpathSync(full);
          if (visited.has(real)) continue;
          visited.add(real);
        }
      }
      if (isDir) {
        if (excludedDirs.has(entry.name)) continue;
        walk(full, excludedDirs);
      } else if (isFile && entry.name.endsWith(".js")) {
        out.push(full);
      }
    }
  };
  const visited = new Set([fs.realpathSync(root)]);
  const defaultExcluded = new Set(["node_modules"]);
  const lib = path.join(root, "lib");
  if (fs.existsSync(lib)) walk(lib, defaultExcluded);
  if (fs.existsSync(path.join(root, "scripts")))
    walk(path.join(root, "scripts"), new Set(["node_modules", "archive"]));
  const test = path.join(root, "test");
  if (fs.existsSync(test)) walk(test, defaultExcluded);
  return out;
}

export function requireSites(text: string): { sites: RequireSite[]; unresolvedCount: number } {
  const sites = [];
  let match;
  REQUIRE_SITE_RE.lastIndex = 0;
  while ((match = REQUIRE_SITE_RE.exec(text)) !== null) {
    sites.push({
      start: match.index,
      end: match.index + match[0].length,
      spec: match[2],
      quote: match[1],
      raw: match[0],
    });
  }
  REQUIRE_ANY_RE.lastIndex = 0;
  let rawCount = 0;
  while ((match = REQUIRE_ANY_RE.exec(text)) !== null) rawCount += 1;
  return { sites, unresolvedCount: rawCount - sites.length };
}

export function resolveSpec(root: string, fromFile: string, spec: string): ResolvedSpec {
  if (!spec.startsWith(".") && !spec.startsWith("/"))
    return { external: true, unresolved: false, file: null, spec };
  const base = spec.startsWith("/") ? spec : path.resolve(path.dirname(fromFile), spec);
  const candidates = [base];
  const ext = path.extname(base);
  if (ext !== ".js" && ext !== ".mjs" && ext !== ".cjs" && ext !== ".json") {
    candidates.push(
      `${base}.js`,
      `${base}.mts`,
      `${base}.mjs`,
      path.join(base, "index.js"),
      path.join(base, "index.mts"),
      `${base}.json`,
    );
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      if (!isInsideRoot(root, candidate))
        return { external: true, unresolved: false, file: null, spec };
      return { external: false, unresolved: false, file: candidate, spec };
    }
  }
  return { external: false, unresolved: true, file: null, spec };
}

export function buildPlan(root: string, targetArgs: string[]): Plan {
  const configErrors: string[] = [];
  const scope = scopeFiles(root);
  const scopeSet = new Set(scope);
  const targets = [];
  const missing = [];
  const outOfScope = [];
  for (const arg of targetArgs) {
    const abs = path.resolve(root, arg);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      if (scopeSet.has(abs) && abs.endsWith(".js")) targets.push(abs);
      else outOfScope.push(abs);
    } else if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
      for (const file of scope)
        if (toComparePath(file).startsWith(`${toComparePath(abs)}/`)) targets.push(file);
    } else {
      missing.push(abs);
    }
  }
  const uniqueTargets = [...new Set(targets)];

  const depsOf = (
    file: string,
  ): { deps: string[]; unresolvedSpecs: string[]; unresolvedCount: number } => {
    const text = fs.readFileSync(file, "utf8");
    const { sites, unresolvedCount } = requireSites(text);
    const deps = [];
    const unresolvedSpecs = [];
    for (const site of sites) {
      const resolved = resolveSpec(root, file, site.spec);
      if (resolved.external) continue;
      if (resolved.unresolved) {
        unresolvedSpecs.push(site.spec);
        continue;
      }
      if (scopeSet.has(resolved.file)) deps.push(resolved.file);
    }
    return { deps: [...new Set(deps)], unresolvedSpecs, unresolvedCount };
  };

  const perTarget = uniqueTargets.map((file) => {
    const { deps, unresolvedSpecs, unresolvedCount } = depsOf(file);
    const blockedBy = deps.filter((dep) => dep.endsWith(".js"));

    const renameMap: Record<string, string> = {};
    renameMap[file] = file.replace(/\.js$/, ".mts");
    return {
      file,
      deps,
      blockedBy,
      unresolvedSpecs,
      unresolvedCount,
      renameMap,
      configFlags: [] as { kind: string; detail: string }[],
    };
  });

  const renamedFiles = new Map(perTarget.map((t) => [t.file, t.renameMap[t.file]]));
  const targetSet = new Set(uniqueTargets);

  const consumerRewrites = [];
  const consumerFlags = [];
  for (const file of scope) {
    if (targetSet.has(file)) continue;
    const text = fs.readFileSync(file, "utf8");
    const { sites, unresolvedCount } = requireSites(text);
    if (unresolvedCount > 0)
      consumerFlags.push({ file, kind: "computed-require", count: unresolvedCount });
    for (const site of sites) {
      const resolved = resolveSpec(root, file, site.spec);
      if (resolved.external || resolved.unresolved) continue;
      const renamed = renamedFiles.get(resolved.file);
      if (!renamed) continue;
      const rel = path.relative(path.dirname(file), renamed).split(path.sep).join("/");
      const newSpec = rel.startsWith(".") ? rel : `./${rel}`;
      if (newSpec === site.spec) continue;
      consumerRewrites.push({
        file,
        start: site.start,
        end: site.end,
        oldRaw: site.raw,
        newRaw: `require(${site.quote}${newSpec}${site.quote})`,
        spec: site.spec,
        newSpec,
        targetFrom: resolved.file,
      });
    }
  }

  const packageJsonEdits = (() => {
    const pkgPath = path.join(root, "package.json");
    if (!fs.existsSync(pkgPath)) return [];
    const parsed = scriptValueSpans(root);
    if (parsed.errors.length > 0) {
      configErrors.push(...parsed.errors);
      return [];
    }
    const edits = [];
    for (const span of parsed.spans) {
      const replacements = [];
      let next = span.value;
      for (const [from, to] of renamedFiles) {
        const fromRel = path.relative(root, from).split(path.sep).join("/");
        const toRel = path.relative(root, to).split(path.sep).join("/");
        const rewritten = replaceScriptPath(next, fromRel, toRel);
        if (rewritten === null) continue;
        replacements.push({ targetFrom: from, fromRel, toRel });
        next = rewritten;
      }
      if (replacements.length > 0)
        edits.push({
          key: span.key,
          start: span.start,
          end: span.end,
          from: span.value,
          to: next,
          raw: parsed.text.slice(span.start, span.end),
          replacements,
        });
    }
    return edits;
  })();

  const tsconfigEdits = (() => {
    const tsconfigPath = path.join(root, "tsconfig.json");
    if (!fs.existsSync(tsconfigPath)) return [];
    const parsed = parseJsoncFile(root, "tsconfig.json");
    if (parsed.errors.length > 0) {
      configErrors.push(...parsed.errors);
      return [];
    }
    if (renamedFiles.size > 0 && rootOwnsNoListEntries(parsed.text)) {
      configErrors.push(
        "tsconfig.json extends a base config and owns no include or files entries; the tool cannot prove the renamed file stays covered, review the base config",
      );
      return [];
    }
    const edits = [];
    const coverageFlags = new Map<string, { kind: string; detail: string }[]>();
    for (const [from, to] of renamedFiles) {
      const fromRel = path.relative(root, from).split(path.sep).join("/");
      const toRel = path.relative(root, to).split(path.sep).join("/");
      const exactEdits = configEditsFor(root, parsed.text, fromRel, ".mts");
      for (const span of exactEdits) edits.push({ ...span, targetFrom: from });
      if (exactEdits.length > 0) continue;
      const entries = configListEntries(parsed.text);
      const fromAbs = toComparePath(path.join(root, fromRel));
      const toAbs = toComparePath(path.join(root, toRel));
      const coversFrom = entries.filter((entry) => includeMatcher(entry, root).test(fromAbs));
      if (coversFrom.length === 0) continue;
      if (entries.some((entry) => includeMatcher(entry, root).test(toAbs))) continue;
      coverageFlags.set(from, [
        {
          kind: "config-excluded",
          detail: `${toRel} is not matched by tsconfig.json after the rename (review: ${coversFrom.join(", ")})`,
        },
      ]);
    }
    for (const t of perTarget) t.configFlags.push(...(coverageFlags.get(t.file) ?? []));
    return edits;
  })();

  return {
    root,
    scope,
    targets: perTarget,
    renamedFiles,
    consumerRewrites,
    consumerFlags,
    packageJsonEdits,
    tsconfigEdits,
    configErrors,
    missing,
    outOfScope,
  };
}
