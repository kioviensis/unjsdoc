import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { transformSyntaxCore } from "./transform.mts";
import { configEditsFor, applyTextEdits, parseConfigTextCached, rootOwnsNoListEntries } from "./jsonc.mts";
import { hasNodeModulesSegment, hasScriptPathToken, includeMatcher, isInsideRoot, relPath, toComparePath } from "./paths.mts";
import { preflightGitMoves } from "./rename.mts";
import { TS_MODE_BLOCKING_KINDS, addFlag } from "./flag-kinds.mts";
import { formatDiagnostic, runProof } from "./proof.mts";

export type Flag = import("./transform.mts").Flag;

export interface TsDiag {
  file: string;
  line: number;
  col: number;
  code: number;
  message: string;
  key: string;
}

export interface TsModeTarget {
  file: string;
  to: string;
  /** "ready" | "ready-starred" | "blocked" | "flagged" */
  status: string;
  blockedBy: string[];
  flags: Flag[];
  allowedKinds: string[];
  newText?: string;
}

export interface TsConsumerFlag {
  file: string;
  kind: string;
  count: number;
  detail?: string;
}

export interface TsScriptFlag {
  key: string;
  reference: string;
}

export interface TsConfigEdit {
  start: number;
  end: number;
  from: string;
  to: string;
  raw: string;
}
export interface TsWrite {
  from: string;
  to: string;
  newText: string;
}

export interface TsPlan {
  root: string;
  mode: "bundler" | "nodenext" | null;
  moduleInfo: string;
  targets: TsModeTarget[];
  consumerFlags: TsConsumerFlag[];
  scriptFlags: TsScriptFlag[];
  configEdits: TsConfigEdit[];
  writes: TsWrite[];
  baselineDiagnostics: TsDiag[];
  configErrors: string[];
  missing: string[];
}

const HARD_FLAG_KINDS = new Set(TS_MODE_BLOCKING_KINDS);

const AMBIGUOUS_SIBLING_EXTS = new Set([".tsx", ".jsx", ".mjs", ".cjs", ".json", ".css"]);

/**
 * Same-stem siblings a bundler may load for an extensionless specifier, so the rename can change which module wins resolution.
 */
function ambiguousSiblings(file: string): string[] {
  const dir = path.dirname(file);
  const stem = path.basename(file, ".js");
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    const dot = name.lastIndexOf(".");
    if (dot <= 0) continue;
    if (name.slice(0, dot) !== stem) continue;
    if (AMBIGUOUS_SIBLING_EXTS.has(name.slice(dot))) out.push(name);
  }
  return out.sort();
}

type ResolveResult = { external: boolean; unresolved: boolean; file: string | null; alias: boolean };

function makeResolver(root: string, options: ts.CompilerOptions) {
  const host: ts.ModuleResolutionHost = {
    fileExists: (file) => fs.existsSync(file) && fs.statSync(file).isFile(),
    readFile: (file) =>
      fs.existsSync(file) && fs.statSync(file).isFile() ? fs.readFileSync(file, "utf8") : undefined,
    directoryExists: (dir) => fs.existsSync(dir) && fs.statSync(dir).isDirectory(),
    getCurrentDirectory: () => root,
  };
  const memo = new Map<string, ResolveResult>();
  const resolve = (fromFile: string, spec: string): ResolveResult => {
    const key = `${fromFile}|${spec}`;
    const cached = memo.get(key);
    if (cached) return cached;
    const result = resolveUncached(fromFile, spec);
    memo.set(key, result);
    return result;
  };
  const resolveUncached = (fromFile: string, spec: string): ResolveResult => {
    const result = ts.resolveModuleName(spec, fromFile, options, host);
    const resolvedFile = result.resolvedModule?.resolvedFileName ?? null;
    if (!resolvedFile) {
      if (spec.startsWith("."))
        return { external: false, unresolved: true, file: null, alias: false };
      return { external: true, unresolved: false, file: null, alias: false };
    }
    if (!isInsideRoot(root, resolvedFile))
      return { external: true, unresolved: false, file: null, alias: false };
    if (!spec.startsWith(".")) {
      if (hasNodeModulesSegment(resolvedFile))
        return { external: true, unresolved: false, file: null, alias: false };
      return { external: false, unresolved: false, file: resolvedFile, alias: true };
    }
    return { external: false, unresolved: false, file: resolvedFile, alias: false };
  };
  return { resolve };
}

function requireSpecs(file: string, text: string): { spec: string; start: number }[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

  const out: { spec: string; start: number }[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "require"
    ) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteralLike(arg)) out.push({ spec: arg.text, start: arg.getStart(sf) });
    }
    node.forEachChild(visit);
  };
  visit(sf);
  return out;
}

function runtimeSpecs(file: string, text: string): { spec: string; kind: "require" | "import" }[] {
  const kind = file.endsWith(".ts")
    ? ts.ScriptKind.TS
    : file.endsWith(".tsx")
      ? ts.ScriptKind.TSX
      : file.endsWith(".jsx")
        ? ts.ScriptKind.JSX
        : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);

  const out: { spec: string; kind: "require" | "import" }[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "require"
    ) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteralLike(arg)) out.push({ spec: arg.text, kind: "require" });
    } else if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      out.push({ spec: node.moduleSpecifier.text, kind: "import" });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      out.push({ spec: node.moduleSpecifier.text, kind: "import" });
    }
    node.forEachChild(visit);
  };
  visit(sf);
  return out;
}

function isEsmSyntax(text: string): boolean {
  const sf = ts.createSourceFile("f.js", text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  return ts.isExternalModule(sf);
}

const NOCHECK_RE = /^[ \t]*\/\/\/?[ \t]*@ts-nocheck\b/m;

function hasNocheck(text: string): boolean {
  return NOCHECK_RE.test(text);
}

function relSpecFrom(fromFile: string, resolvedFile: string): string {
  const rel = path.relative(path.dirname(fromFile), resolvedFile).split(path.sep).join("/");
  return rel.startsWith(".") ? rel : `./${rel}`;
}

function bundlerSpec(fromFile: string, resolvedFile: string): string {
  return relSpecFrom(fromFile, resolvedFile).replace(/\.(?:ts|tsx|d\.ts|js|jsx|mjs|cjs)$/, "");
}

function nodenextSpec(fromFile: string, resolvedFile: string): string {
  return relSpecFrom(fromFile, resolvedFile).replace(/\.(?:ts|tsx)$/, ".js");
}

function parseConfigReal(root: string): {
  text: string;
  parsed: ts.ParsedCommandLine | null;
  errors: string[];
} {
  const configPath = path.join(root, "tsconfig.json");
  if (!fs.existsSync(configPath))
    return { text: "", parsed: null, errors: ["tsconfig.json not found"] };
  const text = fs.readFileSync(configPath, "utf8");

  const errors: string[] = [];

  const host: ts.ParseConfigFileHost = {
    useCaseSensitiveFileNames: true,
    readDirectory: (dir, extensions, excludes, includes, depth) =>
      ts.sys.readDirectory(dir, extensions, excludes, includes, depth),
    fileExists: (file) => fs.existsSync(file) && fs.statSync(file).isFile(),
    readFile: (file) =>
      fs.existsSync(file) && fs.statSync(file).isFile() ? fs.readFileSync(file, "utf8") : undefined,
    getCurrentDirectory: () => root,
    onUnRecoverableConfigFileDiagnostic: (diag) => {
      errors.push(formatDiagnostic(diag, root));
    },
  };
  const parsed = ts.getParsedCommandLineOfConfigFile(configPath, {}, host);
  if (!parsed) return { text, parsed: null, errors: [...errors, "could not parse tsconfig.json"] };
  for (const diag of parsed.errors) {
    if (diag.category === ts.DiagnosticCategory.Error) errors.push(formatDiagnostic(diag, root));
  }
  return { text, parsed, errors };
}

function validateProject(
  root: string,
  parsed: ts.ParsedCommandLine,
): { mode: "bundler" | "nodenext" | null; moduleInfo: string; errors: string[] } {
  const options = parsed.options;

  const errors: string[] = [];
  if (
    parsed.fileNames.length === 0 &&
    parsed.projectReferences &&
    parsed.projectReferences.length > 0
  ) {
    errors.push(
      "tsconfig.json is solution-style (files: [] plus references); --ts needs a config that checks the sources itself",
    );
    return { mode: null, moduleInfo: "", errors };
  }
  if (parsed.fileNames.length === 0) errors.push("tsconfig.json includes no source files");
  if (options.allowJs !== true) errors.push("allowJs must be enabled in tsconfig.json");
  if (options.checkJs !== true) errors.push("checkJs must be enabled in tsconfig.json");
  if (options.noCheck === true) errors.push("noCheck must not be enabled in tsconfig.json");
  if (options.noImplicitAny === false)
    errors.push("noImplicitAny must not be disabled in tsconfig.json");
  if (options.strict !== true) errors.push("strict must be enabled in tsconfig.json");
  const moduleKind = options.module;
  const resolution = options.moduleResolution;
  const moduleInfo = `module=${moduleKind ? ts.ModuleKind[moduleKind] : "default"} moduleResolution=${resolution ? ts.ModuleResolutionKind[resolution] : "default"}`;

  let mode: "bundler" | "nodenext" | null = null;
  if (
    resolution === ts.ModuleResolutionKind.Bundler &&
    (moduleKind === ts.ModuleKind.ESNext ||
      moduleKind === ts.ModuleKind.ES2022 ||
      moduleKind === ts.ModuleKind.ES2015 ||
      moduleKind === ts.ModuleKind.ES2020)
  ) {
    mode = "bundler";
  } else if (moduleKind === ts.ModuleKind.Preserve) {
    mode = "bundler";
  } else if (moduleKind === ts.ModuleKind.NodeNext) {
    mode = "nodenext";
  }
  if (mode === null && errors.length === 0)
    errors.push(
      "--ts needs moduleResolution bundler with an ESM module setting, or module nodenext",
    );
  return { mode, moduleInfo, errors };
}

function nearestPkgType(dir: string, root: string): "module" | "commonjs" | null {
  let current = dir;
  for (;;) {
    const pkg = path.join(current, "package.json");
    if (fs.existsSync(pkg)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(pkg, "utf8"));
        return parsed.type === "module" ? "module" : "commonjs";
      } catch {
        return null;
      }
    }
    if (current === root || path.dirname(current) === current) return null;
    current = path.dirname(current);
  }
}

/**
 * Entries that still match toRel once entries naming fromRel exactly are rewritten to the .ts spelling.
 */
function entriesCoveringTo(
  root: string,
  configText: string,
  fromRel: string,
  toRel: string,
): string[] {
  const edits = configEditsFor(root, configText, fromRel, ".ts");
  const editedByStart = new Map(edits.map((e) => [e.start, e.to]));
  const configPath = path.join(root, "tsconfig.json");
  const sf = parseConfigTextCached(configPath, configText);

  const out: string[] = [];
  for (const stmt of sf.statements) {
    const obj = stmt.expression;
    if (!ts.isObjectLiteralExpression(obj)) continue;
    for (const prop of obj.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const name = prop.name.getText(sf);
      if (name !== `"include"` && name !== `"files"`) continue;
      if (!ts.isArrayLiteralExpression(prop.initializer)) continue;
      for (const el of prop.initializer.elements) {
        if (!ts.isStringLiteral(el)) continue;
        const text = editedByStart.get(el.getStart(sf)) ?? el.text;
        if (includeMatcher(text, root).test(toComparePath(path.join(root, toRel))))
          out.push(el.text);
      }
    }
  }
  return out;
}

/**
 * Entries from include or files that match the given repo-relative path.
 */
function entriesMatchingRel(root: string, configText: string, rel: string): string[] {
  const configPath = path.join(root, "tsconfig.json");
  const sf = parseConfigTextCached(configPath, configText);

  const out: string[] = [];
  for (const stmt of sf.statements) {
    const obj = stmt.expression;
    if (!ts.isObjectLiteralExpression(obj)) continue;
    for (const prop of obj.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const name = prop.name.getText(sf);
      if (name !== `"include"` && name !== `"files"`) continue;
      if (!ts.isArrayLiteralExpression(prop.initializer)) continue;
      for (const el of prop.initializer.elements) {
        if (!ts.isStringLiteral(el)) continue;
        if (includeMatcher(el.text, root).test(toComparePath(path.join(root, rel))))
          out.push(el.text);
      }
    }
  }
  return out;
}

function worktreeSourceFiles(root: string): string[] {
  const out: string[] = [];
  const visited = new Set([fs.realpathSync(root)]);
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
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
        if (entry.name === "node_modules" || entry.name === ".git") continue;
        walk(full);
      } else if (isFile && /\.(?:js|jsx|mjs|cjs|ts|tsx)$/.test(entry.name)) {
        out.push(toComparePath(full));
      }
    }
  };
  walk(root);
  return out;
}

export function buildTsPlan(root: string, targetArgs: string[], allowFlags: Set<string>): TsPlan {
  const plan: TsPlan = {
    root,
    mode: null,
    moduleInfo: "",
    targets: [],
    consumerFlags: [],
    scriptFlags: [],
    configEdits: [],
    writes: [],
    baselineDiagnostics: [],
    configErrors: [],
    missing: [],
  };
  const config = parseConfigReal(root);
  if (config.errors.length > 0 || !config.parsed) {
    plan.configErrors =
      config.errors.length > 0 ? config.errors : ["could not parse tsconfig.json"];
    return plan;
  }
  const parsed = config.parsed;
  const validation = validateProject(root, parsed);
  if (validation.errors.length > 0) {
    plan.configErrors = validation.errors;
    return plan;
  }
  plan.mode = validation.mode;
  plan.moduleInfo = validation.moduleInfo;
  const configText = config.text;
  const rootOwnsLists = !rootOwnsNoListEntries(configText);
  const candidates = parsed.fileNames.filter(
    (f) => f.endsWith(".js") && !hasNodeModulesSegment(f),
  );
  const resolver = makeResolver(root, parsed.options);

  const formatInternalSpec: (fromFile: string, resolvedFile: string) => string =
    plan.mode === "bundler" ? bundlerSpec : nodenextSpec;

  const targets: TsModeTarget[] = [];
  const targetFiles = new Set();
  for (const arg of targetArgs) {
    const abs = toComparePath(path.resolve(root, arg));
    if (!fs.existsSync(abs)) {
      plan.missing.push(abs);
      continue;
    }
    if (fs.statSync(abs).isFile()) {
      if (!candidates.some((c) => toComparePath(c) === abs)) {
        const target = {
          file: abs,
          to: abs.replace(/\.js$/, ".ts"),
          status: "flagged",
          blockedBy: [],
          flags: [],
          allowedKinds: [],
        } as TsModeTarget;
        addFlag(
          target,
          abs.endsWith(".js")
            ? { kind: "outside-project", detail: "not included by tsconfig.json" }
            : { kind: "not-js", detail: "not a .js file" },
        );
        targets.push(target);
        continue;
      }
      if (!targetFiles.has(abs)) {
        targetFiles.add(abs);
        targets.push({
          file: abs,
          to: abs.replace(/\.js$/, ".ts"),
          status: "ready",
          blockedBy: [],
          flags: [],
          allowedKinds: [],
        } as TsModeTarget);
      }
    } else {
      for (const file of candidates) {
        if (!toComparePath(file).startsWith(`${abs}/`)) continue;
        if (targetFiles.has(file)) continue;
        targetFiles.add(file);
        targets.push({
          file,
          to: file.replace(/\.js$/, ".ts"),
          status: "ready",
          blockedBy: [],
          flags: [],
          allowedKinds: [],
        } as TsModeTarget);
      }
    }
  }
  targets.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  plan.targets = targets;

  for (const target of targets) {
    if (target.status === "flagged") continue;
    const text = fs.readFileSync(target.file, "utf8");
    if (isEsmSyntax(text))
      addFlag(target, { kind: "esm-syntax", detail: "file already uses import or export syntax" });
    if (hasNocheck(text))
      addFlag(target, { kind: "ts-nocheck", detail: "file disables checking with @ts-nocheck" });
    if (fs.existsSync(target.to))
      addFlag(target, {
        kind: "destination-exists",
        detail: `${relPath(root, target.to)} already exists`,
      });
    if (plan.mode === "bundler") {
      const siblings = ambiguousSiblings(target.file);
      if (siblings.length > 0)
        addFlag(target, {
          kind: "ambiguous-path",
          detail: `${siblings.join(", ")} competes for the same extensionless specifier; the rename can change which module the bundler loads`,
        });
    }
    const fromRel = relPath(root, target.file);
    const toRel = relPath(root, target.to);
    if (rootOwnsLists && entriesCoveringTo(root, configText, fromRel, toRel).length === 0) {
      const coversFrom = entriesMatchingRel(root, configText, fromRel);
      addFlag(target, {
        kind: "config-excluded",
        detail:
          coversFrom.length > 0
            ? `${toRel} is not matched by tsconfig.json after the rename (review: ${coversFrom.join(", ")})`
            : `${toRel} is not matched by tsconfig.json after the rename`,
      });
    }
    if (plan.mode === "nodenext" && nearestPkgType(path.dirname(target.file), root) !== "module")
      addFlag(target, {
        kind: "cjs-package",
        detail: "the nearest package.json does not declare type module",
      });
    const hardFlags = target.flags.filter((f) => HARD_FLAG_KINDS.has(f.kind));
    if (hardFlags.length > 0) {
      target.status = "flagged";
      continue;
    }
    for (const { spec } of requireSpecs(target.file, text)) {
      const resolved = resolver.resolve(target.file, spec);
      if (resolved.unresolved) {
        addFlag(target, {
          kind: "unresolved-relative",
          detail: `require("${spec}") resolves to nothing`,
        });
        continue;
      }
      if (resolved.alias) {
        addFlag(target, {
          kind: "local-alias",
          detail: `require("${spec}") resolves through a local alias, not through a package`,
        });
        continue;
      }
      if (resolved.file && resolved.file.endsWith(".js") && !resolved.file.endsWith(".d.ts"))
        if (!target.blockedBy.includes(resolved.file)) target.blockedBy.push(resolved.file);
    }
    const soft = target.flags.filter((f) => !HARD_FLAG_KINDS.has(f.kind));
    const blocking = soft.filter((f) => !allowFlags.has(f.kind));
    if (blocking.length > 0) {
      target.status = "flagged";
      continue;
    }
    for (const f of soft) {
      const kind = f.kind as string;
      if (!target.allowedKinds.includes(kind)) target.allowedKinds.push(kind);
    }
    if (target.blockedBy.length > 0) {
      target.status = "blocked";
      continue;
    }
  }

  for (const target of targets) {
    if (target.status !== "ready") continue;
    const sourceText = fs.readFileSync(target.file, "utf8");
    const { newText, flags } = transformSyntaxCore({
      filePath: target.file,
      sourceText,
      resolveSpec: (spec) => {
        const r = resolver.resolve(target.file, spec);
        if (r.external || r.alias) return { external: true, unresolved: false, file: null, spec };
        if (r.unresolved || r.file === null)
          return { external: false, unresolved: true, file: null, spec };
        return { external: false, unresolved: false, file: r.file, spec };
      },
      formatInternalSpec,
    });
    const blocking = flags.filter((f) => !allowFlags.has(f.kind));
    for (const flag of blocking) addFlag(target, flag);
    for (const flag of flags) {
      if (allowFlags.has(flag.kind) && !target.allowedKinds.includes(flag.kind))
        target.allowedKinds.push(flag.kind as string);
    }
    if (blocking.length > 0) {
      target.status = "flagged";
      continue;
    }
    target.newText = newText;
  }

  const proofCandidates: TsModeTarget[] = targets.filter((t) => t.status === "ready");

  const { accepted, baselineDiagnostics } = runProof({
    root,
    parsed,
    configText,
    candidates: proofCandidates,
    allowFlags,
  });
  plan.baselineDiagnostics = baselineDiagnostics;

  for (const t of accepted) {
    t.status = t.allowedKinds.length > 0 ? "ready-starred" : "ready";
    plan.writes.push({ from: t.file, to: t.to, newText: t.newText ?? "" });
    plan.configEdits.push(...configEditsFor(root, configText, relPath(root, t.file), ".ts"));
  }

  const acceptedFroms = new Set(accepted.map((t) => t.file));
  if (plan.mode === "bundler" && acceptedFroms.size > 0) {
    const targetSet = new Set(targets.map((t) => toComparePath(t.file)));
    for (const file of worktreeSourceFiles(root)) {
      if (targetSet.has(file)) continue;
      const text = fs.readFileSync(file, "utf8");
      let count = 0;

      const specs: string[] = [];
      for (const { spec } of runtimeSpecs(file, text)) {
        if (!spec.endsWith(".js")) continue;
        const resolved = resolver.resolve(file, spec);
        if (resolved.file && acceptedFroms.has(resolved.file)) {
          count += 1;
          specs.push(spec);
        }
      }
      if (count > 0)
        plan.consumerFlags.push({
          file,
          kind: "explicit-js-reference",
          count,
          detail: `${specs.join(", ")} names a file that becomes .ts; update the reference`,
        });
    }
  }

  const pkgPath = path.join(root, "package.json");
  if (acceptedFroms.size > 0 && fs.existsSync(pkgPath)) {
    let pkg = null;
    try {
      pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    } catch (err) {
      plan.configErrors.push(`package.json is not valid JSON: ${(err as Error).message}`);
    }
    if (pkg) {
      for (const [key, value] of Object.entries(pkg.scripts ?? {})) {
        if (typeof value !== "string") continue;
        for (const from of acceptedFroms) {
          const fromRel = relPath(root, from);
          if (hasScriptPathToken(value, fromRel)) plan.scriptFlags.push({ key, reference: fromRel });
        }
      }
    }
  }

  return plan;
}

export function applyTsWrites({
  root,
  writes,
  configEdits,
}: {
  root: string;
  writes: TsWrite[];
  configEdits: TsConfigEdit[];
}) {
  preflightGitMoves(root, writes);
  if (configEdits.length > 0) {
    const configPath = path.join(root, "tsconfig.json");
    const configText = fs.readFileSync(configPath, "utf8");
    for (const edit of configEdits) {
      const current = configText.slice(edit.start, edit.end);
      if (current !== edit.raw)
        throw new Error(
          `write failed: tsconfig.json changed since the plan was built (expected ${JSON.stringify(edit.from)}, found ${JSON.stringify(current)})`,
        );
    }
  }
  for (const write of writes) fs.renameSync(write.from, write.to);
  for (const write of writes) fs.writeFileSync(write.to, write.newText);
  if (configEdits.length > 0) {
    const configPath = path.join(root, "tsconfig.json");
    fs.writeFileSync(configPath, applyTextEdits(fs.readFileSync(configPath, "utf8"), configEdits));
  }

  const stagePaths = new Set<string>();
  for (const write of writes) {
    stagePaths.add(write.from);
    stagePaths.add(write.to);
  }
  if (configEdits.length > 0) stagePaths.add(path.join(root, "tsconfig.json"));
  execFileSync("git", ["add", "--", ...stagePaths], {
    cwd: root,
    stdio: ["ignore", "ignore", "pipe"],
  });
}
