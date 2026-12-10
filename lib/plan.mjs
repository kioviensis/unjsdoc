import fs from "node:fs";
import path from "node:path";

const REQUIRE_SITE_RE = /(?<![.\w$])require\s*\(\s*(["'])([^"'\n]+)\1\s*\)/g;
const REQUIRE_ANY_RE = /(?<![.\w$])require\s*\(/g;

/**
 * @typedef {{ external: true, unresolved: false, file: null, spec: string }} ExternalSpec
 * @typedef {{ external: false, unresolved: true, file: null, spec: string }} UnresolvedSpec
 * @typedef {{ external: false, unresolved: false, file: string, spec: string }} ResolvedFileSpec
 */

/**
 * Result of resolving a require specifier: an external package, an
 * in-repository file, or a specifier that resolves to nothing.
 * @typedef {ExternalSpec | UnresolvedSpec | ResolvedFileSpec} ResolvedSpec
 */

/**
 * @typedef {object} RequireSite
 * @property {number} start
 * @property {number} end
 * @property {string} spec
 * @property {string} quote
 * @property {string} raw
 */

/**
 * @typedef {object} Target
 * @property {string} file
 * @property {string[]} deps
 * @property {string[]} blockedBy
 * @property {string[]} unresolvedSpecs
 * @property {number} unresolvedCount
 * @property {Record<string, string>} renameMap
 */

/**
 * @typedef {object} ConsumerRewrite
 * @property {string} file
 * @property {number} start
 * @property {number} end
 * @property {string} oldRaw
 * @property {string} newRaw
 * @property {string} spec
 * @property {string} newSpec
 */

/**
 * @typedef {object} ConsumerFlag
 * @property {string} file
 * @property {string} kind
 * @property {number} count
 */

/**
 * @typedef {object} PackageJsonEdit
 * @property {string} key
 * @property {string} from
 * @property {string} to
 */

/**
 * @typedef {object} TsconfigEdit
 * @property {number} index
 * @property {string} from
 * @property {string} to
 */

/**
 * @typedef {object} Plan
 * @property {string} root
 * @property {string[]} scope
 * @property {Target[]} targets
 * @property {Map<string, string>} renamedFiles
 * @property {ConsumerRewrite[]} consumerRewrites
 * @property {ConsumerFlag[]} consumerFlags
 * @property {PackageJsonEdit[]} packageJsonEdits
 * @property {TsconfigEdit[]} tsconfigEdits
 * @property {string[]} missing
 */

/** @param {string} root @returns {string[]} */
export function scopeFiles(root) {
  const out = [];
  /** @param {string} abs @param {boolean} recursive */
  const walk = (abs, recursive) => {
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

/**
 * @param {string} text
 * @returns {{ sites: RequireSite[], unresolvedCount: number }}
 */
export function requireSites(text) {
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

/**
 * @param {string} root
 * @param {string} fromFile
 * @param {string} spec
 * @returns {ResolvedSpec}
 */
export function resolveSpec(root, fromFile, spec) {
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

/** @param {string} root @param {string[]} targetArgs @returns {Plan} */
export function buildPlan(root, targetArgs) {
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

  /** @param {string} file @returns {{ deps: string[], unresolvedSpecs: string[], unresolvedCount: number }} */
  const depsOf = (file) => {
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
    /** @type {Record<string, string>} */
    const renameMap = {};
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
