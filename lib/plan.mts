import fs from "node:fs";
import path from "node:path";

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
}

export interface ConsumerRewrite {
  file: string;
  start: number;
  end: number;
  oldRaw: string;
  newRaw: string;
  spec: string;
  newSpec: string;
}

export interface ConsumerFlag {
  file: string;
  kind: string;
  count: number;
}

export interface PackageJsonEdit {
  key: string;
  from: string;
  to: string;
}

export interface TsconfigEdit {
  index: number;
  from: string;
  to: string;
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
  missing: string[];
}

export function scopeFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (abs: string, recursive: boolean) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const full = path.join(abs, entry.name);
      if (entry.isDirectory()) {
        if (recursive) walk(full, recursive);
      } else if (entry.isFile() && entry.name.endsWith(".js")) {
        out.push(full);
      }
    }
  };
  const lib = path.join(root, "lib");
  if (fs.existsSync(lib)) walk(lib, true);
  const scripts = path.join(root, "scripts");
  if (fs.existsSync(scripts)) {
    for (const entry of fs.readdirSync(scripts, { withFileTypes: true })) {
      const full = path.join(scripts, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "archive" && entry.name !== "node_modules") walk(full, true);
      } else if (entry.isFile() && entry.name.endsWith(".js")) {
        out.push(full);
      }
    }
  }
  const test = path.join(root, "test");
  if (fs.existsSync(test)) walk(test, true);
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
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile())
      return { external: false, unresolved: false, file: candidate, spec };
  }
  return { external: false, unresolved: true, file: null, spec };
}

export function buildPlan(root: string, targetArgs: string[]): Plan {
  const scope = scopeFiles(root);
  const scopeSet = new Set(scope);
  const targets = [];
  const missing = [];
  for (const arg of targetArgs) {
    const abs = path.resolve(root, arg);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      if (scopeSet.has(abs) && abs.endsWith(".js")) targets.push(abs);
    } else if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
      for (const file of scope)
        if (file.startsWith(`${abs}/`) || file.startsWith(`${abs}${path.sep}`)) targets.push(file);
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
    return { file, deps, blockedBy, unresolvedSpecs, unresolvedCount, renameMap };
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
      });
    }
  }

  const packageJsonEdits = (() => {
    const pkgPath = path.join(root, "package.json");
    if (!fs.existsSync(pkgPath)) return [];
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    const edits = [];
    for (const [key, value] of Object.entries(pkg.scripts ?? {})) {
      if (typeof value !== "string") continue;
      let next = value;
      for (const [from, to] of renamedFiles) {
        const fromRel = path.relative(root, from).split(path.sep).join("/");
        next = next.split(fromRel).join(path.relative(root, to).split(path.sep).join("/"));
      }
      if (next !== value) edits.push({ key, from: value, to: next });
    }
    return edits;
  })();

  const tsconfigEdits = (() => {
    const tsconfigPath = path.join(root, "tsconfig.json");
    if (!fs.existsSync(tsconfigPath)) return [];
    const tsconfig = JSON.parse(fs.readFileSync(tsconfigPath, "utf8"));
    const edits = [];
    const includes = tsconfig.include ?? [];
    for (let i = 0; i < includes.length; i += 1) {
      const entry = includes[i];
      const fromRoot = path.join(root, entry);
      const renamed = renamedFiles.get(fromRoot);
      if (renamed)
        edits.push({
          index: i,
          from: entry,
          to: path.relative(root, renamed).split(path.sep).join("/"),
        });
    }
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
    missing,
  };
}
