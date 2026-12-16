import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { transformSyntaxCore } from "./transform.mts";

/**
 * @typedef {import("./transform.mts").Flag} Flag
 */

/**
 * @typedef {object} TsDiag
 * @property {string} file
 * @property {number} line
 * @property {number} col
 * @property {number} code
 * @property {string} message
 * @property {string} key
 */

/**
 * @typedef {object} TsModeTarget
 * @property {string} file
 * @property {string} to
 * @property {string} status "ready" | "ready-starred" | "blocked" | "flagged"
 * @property {string[]} blockedBy
 * @property {Flag[]} flags
 * @property {string[]} allowedKinds
 * @property {string} [newText]
 */

/**
 * @typedef {object} TsConsumerFlag
 * @property {string} file
 * @property {string} kind
 * @property {number} count
 * @property {string} [detail]
 */

/**
 * @typedef {object} TsScriptFlag
 * @property {string} key
 * @property {string} reference
 */

/**
 * @typedef {object} TsConfigEdit
 * @property {number} start
 * @property {number} end
 * @property {string} from
 * @property {string} to
 */

/**
 * @typedef {object} TsWrite
 * @property {string} from
 * @property {string} to
 * @property {string} newText
 */

/**
 * @typedef {object} TsPlan
 * @property {string} root
 * @property {"bundler" | "nodenext" | null} mode
 * @property {string} moduleInfo
 * @property {TsModeTarget[]} targets
 * @property {TsConsumerFlag[]} consumerFlags
 * @property {TsScriptFlag[]} scriptFlags
 * @property {TsConfigEdit[]} configEdits
 * @property {TsWrite[]} writes
 * @property {TsDiag[]} baselineDiagnostics
 * @property {string[]} configErrors
 * @property {string[]} missing
 */

const HARD_FLAG_KINDS = new Set([
  "destination-exists",
  "config-excluded",
  "outside-project",
  "not-js",
]);

const AMBIGUOUS_SIBLING_EXTS = new Set([".tsx", ".jsx", ".mjs", ".cjs", ".json", ".css"]);

/**
 * Same-stem siblings a bundler may load for an extensionless specifier, so the rename can change which module wins resolution.
 * @param {string} file
 * @returns {string[]}
 */
function ambiguousSiblings(file) {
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

/** @param {string} root @param {string} abs @returns {string} */
function relPath(root, abs) {
  return path.relative(root, abs).split(path.sep).join("/");
}

/** @param {ts.Diagnostic} diag @param {string} root @returns {string} */
function formatDiagnostic(diag, root) {
  if (diag.file) {
    const pos = diag.file.getLineAndCharacterOfPosition(diag.start ?? 0);
    return `${relPath(root, diag.file.fileName)}:${pos.line + 1}:${pos.character + 1} TS${diag.code} ${ts.flattenDiagnosticMessageText(diag.messageText, " ")}`;
  }
  return `tsconfig.json TS${diag.code} ${ts.flattenDiagnosticMessageText(diag.messageText, " ")}`;
}

/**
 * @param {string} root
 * @param {ts.CompilerOptions} options
 */
function makeResolver(root, options) {
  /** @type {ts.ModuleResolutionHost} */
  const host = {
    fileExists: (file) => fs.existsSync(file) && fs.statSync(file).isFile(),
    readFile: (file) =>
      fs.existsSync(file) && fs.statSync(file).isFile() ? fs.readFileSync(file, "utf8") : undefined,
    directoryExists: (dir) => fs.existsSync(dir) && fs.statSync(dir).isDirectory(),
    getCurrentDirectory: () => root,
  };
  /**
   * @param {string} fromFile
   * @param {string} spec
   * @returns {{ external: boolean, unresolved: boolean, file: string | null, alias: boolean }}
   */
  const resolve = (fromFile, spec) => {
    const result = ts.resolveModuleName(spec, fromFile, options, host);
    const resolvedFile = result.resolvedModule?.resolvedFileName ?? null;
    if (!resolvedFile) {
      if (spec.startsWith("."))
        return { external: false, unresolved: true, file: null, alias: false };
      return { external: true, unresolved: false, file: null, alias: false };
    }
    if (!spec.startsWith(".")) {
      const isPackage = resolvedFile.split(path.sep).includes("node_modules");
      if (isPackage) return { external: true, unresolved: false, file: null, alias: false };
      return { external: false, unresolved: false, file: resolvedFile, alias: true };
    }
    return { external: false, unresolved: false, file: resolvedFile, alias: false };
  };
  return { resolve };
}

/**
 * @param {string} file
 * @param {string} text
 * @returns {{ spec: string, start: number }[]}
 */
function requireSpecs(file, text) {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  /** @type {{ spec: string, start: number }[]} */
  const out = [];
  /** @param {ts.Node} node */
  const visit = (node) => {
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

/**
 * @param {string} file
 * @param {string} text
 * @returns {{ spec: string, kind: "require" | "import" }[]}
 */
function runtimeSpecs(file, text) {
  const kind = file.endsWith(".ts")
    ? ts.ScriptKind.TS
    : file.endsWith(".tsx")
      ? ts.ScriptKind.TSX
      : file.endsWith(".jsx")
        ? ts.ScriptKind.JSX
        : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  /** @type {{ spec: string, kind: "require" | "import" }[]} */
  const out = [];
  /** @param {ts.Node} node */
  const visit = (node) => {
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

/** @param {string} text @returns {boolean} */
function isEsmSyntax(text) {
  const sf = ts.createSourceFile("f.js", text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  return ts.isExternalModule(sf);
}

const NOCHECK_RE = /^\s*(?:\/\/|\/\*\*)[ \t]*@ts-nocheck\b/m;

/** @param {string} text @returns {boolean} */
function hasNocheck(text) {
  return NOCHECK_RE.test(text);
}

/** @param {string} fromFile @param {string} resolvedFile @returns {string} */
function relSpecFrom(fromFile, resolvedFile) {
  const rel = path.relative(path.dirname(fromFile), resolvedFile).split(path.sep).join("/");
  return rel.startsWith(".") ? rel : `./${rel}`;
}

/** @param {string} fromFile @param {string} resolvedFile @returns {string} */
function bundlerSpec(fromFile, resolvedFile) {
  return relSpecFrom(fromFile, resolvedFile).replace(/\.(?:ts|tsx|d\.ts|js|jsx|mjs|cjs)$/, "");
}

/** @param {string} fromFile @param {string} resolvedFile @returns {string} */
function nodenextSpec(fromFile, resolvedFile) {
  return relSpecFrom(fromFile, resolvedFile).replace(/\.(?:ts|tsx)$/, ".js");
}

/** @param {string} abs @returns {RegExp} */
function pathToRegExp(abs) {
  const escaped = abs.replace(/[.+^${}()|[\]\\]/g, (ch) => `\\${ch}`);
  let out = "";
  let i = 0;
  while (i < escaped.length) {
    const ch = escaped[i];
    if (ch === "*" && escaped[i + 1] === "*") {
      const hasSlash = escaped[i + 2] === "/";
      out += hasSlash ? "(?:[^/]+/)*" : ".*";
      i += hasSlash ? 3 : 2;
    } else if (ch === "*") {
      out += "[^/]*";
      i += 1;
    } else if (ch === "?") {
      out += "[^/]";
      i += 1;
    } else {
      out += ch;
      i += 1;
    }
  }
  return new RegExp(`^${out}$`);
}

/**
 * @param {string} pattern
 * @param {string} root
 * @returns {RegExp}
 */
function includeMatcher(pattern, root) {
  const abs = path.isAbsolute(pattern) ? pattern : path.join(root, pattern);
  if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
    return new RegExp(`^${abs.replace(/[.+^${}()|[\]\\]/g, "\\$&")}/.+$`);
  }
  return pathToRegExp(abs);
}

/**
 * @param {string} root
 * @returns {{ text: string, parsed: ts.ParsedCommandLine | null, errors: string[] }}
 */
function parseConfigReal(root) {
  const configPath = path.join(root, "tsconfig.json");
  if (!fs.existsSync(configPath))
    return { text: "", parsed: null, errors: ["tsconfig.json not found"] };
  const text = fs.readFileSync(configPath, "utf8");
  /** @type {string[]} */
  const errors = [];
  /** @type {ts.ParseConfigFileHost} */
  const host = {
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

/**
 * @param {string} root
 * @param {ts.ParsedCommandLine} parsed
 * @returns {{ mode: "bundler" | "nodenext" | null, moduleInfo: string, errors: string[] }}
 */
function validateProject(root, parsed) {
  const options = parsed.options;
  /** @type {string[]} */
  const errors = [];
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
  /** @type {"bundler" | "nodenext" | null} */
  let mode = null;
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

/**
 * @param {string} dir
 * @param {string} root
 * @returns {"module" | "commonjs" | null}
 */
function nearestPkgType(dir, root) {
  let current = dir;
  for (;;) {
    const pkg = path.join(current, "package.json");
    if (fs.existsSync(pkg)) {
      const parsed = JSON.parse(fs.readFileSync(pkg, "utf8"));
      return parsed.type === "module" ? "module" : "commonjs";
    }
    if (current === root || path.dirname(current) === current) return null;
    current = path.dirname(current);
  }
}

/**
 * @param {ts.Program} program
 * @param {string} root
 * @returns {TsDiag[]}
 */
function collectErrors(program, root) {
  /** @type {TsDiag[]} */
  const out = [];
  for (const diag of ts.getPreEmitDiagnostics(program)) {
    if (diag.category !== ts.DiagnosticCategory.Error) continue;
    const file = diag.file?.fileName ?? "";
    const pos = diag.file?.getLineAndCharacterOfPosition(diag.start ?? 0);
    out.push({
      file: file ? relPath(root, file) : "tsconfig.json",
      line: pos ? pos.line + 1 : 0,
      col: pos ? pos.character + 1 : 0,
      code: diag.code,
      message: ts.flattenDiagnosticMessageText(diag.messageText, " "),
      key: `${file}|${diag.code}|${diag.start ?? 0}`,
    });
  }
  return out;
}

/**
 * @param {string} root
 * @param {ts.ParsedCommandLine} parsed
 * @returns {TsDiag[]}
 */
function compileBaseline(root, parsed) {
  const options = { ...parsed.options, noEmit: true, noCheck: false };
  const program = ts.createProgram({ rootNames: parsed.fileNames, options });
  return collectErrors(program, root);
}

/**
 * @param {string} root
 * @param {string} editedText
 * @param {Map<string, string>} overlay
 * @param {Set<string>} removed
 * @returns {{ fileNames: string[], diags: TsDiag[] }}
 */
function compileProposed(root, editedText, overlay, removed) {
  const configPath = path.join(root, "tsconfig.json");
  /** @type {string[]} */
  const errors = [];
  /** @type {ts.ParseConfigFileHost} */
  const configHost = {
    useCaseSensitiveFileNames: true,
    readDirectory: (dir, extensions, excludes, includes, depth) => {
      const real = ts.sys.readDirectory(dir, extensions, excludes, includes, depth);
      const kept = real.filter((f) => !removed.has(f) && !overlay.has(f));
      const includeRes = (includes ?? []).map((p) => includeMatcher(p, root));
      const excludeRes = (excludes ?? []).map((p) => includeMatcher(p, root));
      for (const file of overlay.keys()) {
        if (!includeRes.some((re) => re.test(file))) continue;
        if (excludeRes.some((re) => re.test(file))) continue;
        if (extensions && extensions.length > 0 && !extensions.includes(path.extname(file)))
          continue;
        kept.push(file);
      }
      return kept;
    },
    fileExists: (file) => overlay.has(file) || (fs.existsSync(file) && fs.statSync(file).isFile()),
    readFile: (file) => {
      if (file === configPath) return editedText;
      const text = overlay.get(file);
      if (text !== undefined) return text;
      return fs.existsSync(file) && fs.statSync(file).isFile()
        ? fs.readFileSync(file, "utf8")
        : undefined;
    },
    getCurrentDirectory: () => root,
    onUnRecoverableConfigFileDiagnostic: (diag) => {
      errors.push(formatDiagnostic(diag, root));
    },
  };
  const reparsed = ts.getParsedCommandLineOfConfigFile(configPath, {}, configHost);
  if (!reparsed) return { fileNames: [], diags: errors.map(toTsDiag) };
  const options = { ...reparsed.options, noEmit: true, noCheck: false };
  const baseHost = ts.createCompilerHost(options, false);
  /** @type {ts.CompilerHost} */
  const host = {
    getSourceFile: (fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile) => {
      const text = overlay.get(fileName);
      if (text !== undefined)
        return ts.createSourceFile(fileName, text, languageVersionOrOptions, true);
      if (removed.has(fileName)) return undefined;
      return baseHost.getSourceFile(
        fileName,
        languageVersionOrOptions,
        onError,
        shouldCreateNewSourceFile,
      );
    },
    writeFile: () => {},
    fileExists: (file) => overlay.has(file) || (fs.existsSync(file) && fs.statSync(file).isFile()),
    readFile: (file) => {
      const text = overlay.get(file);
      if (text !== undefined) return text;
      return fs.existsSync(file) && fs.statSync(file).isFile()
        ? fs.readFileSync(file, "utf8")
        : undefined;
    },
    directoryExists: (dir) => fs.existsSync(dir) && fs.statSync(dir).isDirectory(),
    getDirectories: (dir) => baseHost.getDirectories?.(dir) ?? [],
    readDirectory: (dir, extensions, excludes, includes, depth) => [
      ...configHost.readDirectory(dir, extensions, excludes, includes, depth),
    ],
    realpath: (p) => (overlay.has(p) ? p : baseHost.realpath ? baseHost.realpath(p) : p),
    getCurrentDirectory: () => root,
    useCaseSensitiveFileNames: () => true,
    getCanonicalFileName: (f) => baseHost.getCanonicalFileName(f),
    getDefaultLibFileName: (o) => baseHost.getDefaultLibFileName(o),
    getNewLine: () => baseHost.getNewLine(),
  };
  const program = ts.createProgram({ rootNames: reparsed.fileNames, options, host });
  const diags = [...errors.map(toTsDiag), ...collectErrors(program, root)];
  return { fileNames: reparsed.fileNames, diags };
}

/** @param {string} message @returns {TsDiag} */
function toTsDiag(message) {
  return { file: "tsconfig.json", line: 0, col: 0, code: 0, message, key: `config|0|${message}` };
}

/**
 * @param {string} configText
 * @param {TsConfigEdit[]} edits
 * @returns {string}
 */
function applyTextEdits(configText, edits) {
  let out = configText;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    out = out.slice(0, edit.start) + JSON.stringify(edit.to) + out.slice(edit.end);
  }
  return out;
}

/**
 * Entries from include or files that exactly name fromRel, spelled with or without a leading "./" or as an absolute path.
 * @param {string} root
 * @param {string} configText
 * @param {string} fromRel
 * @returns {TsConfigEdit[]}
 */
function configEditsFor(root, configText, fromRel) {
  const configPath = path.join(root, "tsconfig.json");
  const sf = ts.parseJsonText(configPath, configText);
  /** @type {TsConfigEdit[]} */
  const edits = [];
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
        const norm = el.text.startsWith("./") ? el.text.slice(2) : el.text;
        const matches =
          norm === fromRel || (path.isAbsolute(norm) && norm === path.join(root, fromRel));
        if (!matches) continue;
        edits.push({
          start: el.getStart(sf),
          end: el.end,
          from: el.text,
          to: el.text.replace(/\.js$/, ".ts"),
        });
      }
    }
  }
  return edits;
}

/**
 * Entries that still match toRel once entries naming fromRel exactly are rewritten to the .ts spelling.
 * @param {string} root
 * @param {string} configText
 * @param {string} fromRel
 * @param {string} toRel
 * @returns {string[]}
 */
function entriesCoveringTo(root, configText, fromRel, toRel) {
  const edits = configEditsFor(root, configText, fromRel);
  const editedByStart = new Map(edits.map((e) => [e.start, e.to]));
  const configPath = path.join(root, "tsconfig.json");
  const sf = ts.parseJsonText(configPath, configText);
  /** @type {string[]} */
  const out = [];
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
        if (includeMatcher(text, root).test(path.join(root, toRel))) out.push(el.text);
      }
    }
  }
  return out;
}

/**
 * Entries from include or files that match the given repo-relative path.
 * @param {string} root
 * @param {string} configText
 * @param {string} rel
 * @returns {string[]}
 */
function entriesMatchingRel(root, configText, rel) {
  const configPath = path.join(root, "tsconfig.json");
  const sf = ts.parseJsonText(configPath, configText);
  /** @type {string[]} */
  const out = [];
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
        if (includeMatcher(el.text, root).test(path.join(root, rel))) out.push(el.text);
      }
    }
  }
  return out;
}

/** @param {string} detail @returns {string} */
function trunc(detail) {
  return detail.length > 90 ? `${detail.slice(0, 87)}...` : detail;
}

/**
 * @param {TsModeTarget} target
 * @param {Flag} flag
 */
function addFlag(target, flag) {
  const dup = target.flags.some(
    (f) => f.kind === flag.kind && (f.detail ?? "") === (flag.detail ?? ""),
  );
  if (!dup) target.flags.push(flag);
}

/**
 * @param {string} root
 * @param {string[]} targetArgs
 * @param {Set<string>} allowFlags
 * @returns {TsPlan}
 */
export function buildTsPlan(root, targetArgs, allowFlags) {
  /** @type {TsPlan} */
  const plan = {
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
  const candidates = parsed.fileNames.filter(
    (f) => f.endsWith(".js") && !f.includes(`${path.sep}node_modules${path.sep}`),
  );
  const resolver = makeResolver(root, parsed.options);
  /** @type {(fromFile: string, resolvedFile: string) => string} */
  const formatInternalSpec = plan.mode === "bundler" ? bundlerSpec : nodenextSpec;

  /** @type {TsModeTarget[]} */
  const targets = [];
  const targetFiles = new Set();
  for (const arg of targetArgs) {
    const abs = path.resolve(root, arg);
    if (!fs.existsSync(abs)) {
      plan.missing.push(abs);
      continue;
    }
    if (fs.statSync(abs).isFile()) {
      if (!candidates.includes(abs)) {
        const target = /** @type {TsModeTarget} */ ({
          file: abs,
          to: abs.replace(/\.js$/, ".ts"),
          status: "flagged",
          blockedBy: [],
          flags: [],
          allowedKinds: [],
        });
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
        targets.push(
          /** @type {TsModeTarget} */ ({
            file: abs,
            to: abs.replace(/\.js$/, ".ts"),
            status: "ready",
            blockedBy: [],
            flags: [],
            allowedKinds: [],
          }),
        );
      }
    } else {
      for (const file of candidates) {
        if (!file.startsWith(`${abs}${path.sep}`)) continue;
        if (targetFiles.has(file)) continue;
        targetFiles.add(file);
        targets.push(
          /** @type {TsModeTarget} */ ({
            file,
            to: file.replace(/\.js$/, ".ts"),
            status: "ready",
            blockedBy: [],
            flags: [],
            allowedKinds: [],
          }),
        );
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
    if (entriesCoveringTo(root, configText, fromRel, toRel).length === 0) {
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
      const kind = /** @type {string} */ (f.kind);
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
        target.allowedKinds.push(/** @type {string} */ (flag.kind));
    }
    if (blocking.length > 0) {
      target.status = "flagged";
      continue;
    }
    target.newText = newText;
  }

  /** @type {TsModeTarget[]} */
  const proofCandidates = targets.filter((t) => t.status === "ready");

  /** @type {TsModeTarget[]} */
  const accepted = [];
  const expectedKeys = new Set();
  if (proofCandidates.length > 0) {
    const baseline = compileBaseline(root, parsed);
    plan.baselineDiagnostics = baseline;
    if (baseline.length === 0) {
      /** @param {TsModeTarget[]} batch @returns {{ live: TsModeTarget[], newErrors: TsDiag[] }} */
      const attempt = (batch) => {
        const active = [...accepted, ...batch];
        const edits = active.flatMap((t) =>
          configEditsFor(root, configText, relPath(root, t.file)),
        );
        const editedText = applyTextEdits(configText, edits);
        const overlay = new Map(
          active.map((t) => {
            if (t.newText === undefined)
              throw new Error(
                `internal: proof candidate ${relPath(root, t.file)} has no transformed text`,
              );
            return [t.to, t.newText];
          }),
        );
        const removed = new Set(active.map((t) => t.file));
        const result = compileProposed(root, editedText, overlay, removed);
        for (const t of batch) {
          if (result.fileNames.includes(t.to)) continue;
          if (t.flags.some((f) => f.kind === "config-excluded")) continue;
          addFlag(t, {
            kind: "config-excluded",
            detail: `${relPath(root, t.to)} was matched before the rename but the compiled program dropped it`,
          });
          t.status = "flagged";
        }
        const live = batch.filter((t) => t.status === "ready");
        return { live, newErrors: result.diags.filter((d) => !expectedKeys.has(d.key)) };
      };
      const batchResult = attempt(proofCandidates);
      if (batchResult.newErrors.length === 0) {
        accepted.push(...batchResult.live);
      } else {
        for (const t of proofCandidates) {
          if (t.status !== "ready") continue;
          const single = attempt([t]);
          if (single.newErrors.length === 0) {
            accepted.push(t);
            continue;
          }
          if (allowFlags.has("residual-typing")) {
            for (const e of single.newErrors) expectedKeys.add(e.key);
            if (!t.allowedKinds.includes("residual-typing")) t.allowedKinds.push("residual-typing");
            accepted.push(t);
            continue;
          }
          for (const e of single.newErrors) {
            addFlag(t, {
              kind: "residual-typing",
              detail: trunc(`${e.file}:${e.line}:${e.col} TS${e.code} ${e.message}`),
            });
          }
          t.status = "flagged";
        }
      }
    } else {
      for (const t of proofCandidates) {
        t.status = "blocked";
      }
    }
  }

  for (const t of accepted) {
    t.status = t.allowedKinds.length > 0 ? "ready-starred" : "ready";
    plan.writes.push({ from: t.file, to: t.to, newText: t.newText ?? "" });
    plan.configEdits.push(...configEditsFor(root, configText, relPath(root, t.file)));
  }

  const acceptedFroms = new Set(accepted.map((t) => t.file));
  if (plan.mode === "bundler" && acceptedFroms.size > 0) {
    const targetSet = new Set(targets.map((t) => t.file));
    for (const file of parsed.fileNames) {
      if (!/\.(?:js|jsx|ts|tsx|mjs|cjs)$/.test(file) || targetSet.has(file)) continue;
      const text = fs.readFileSync(file, "utf8");
      let count = 0;
      /** @type {string[]} */
      const specs = [];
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
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    for (const [key, value] of Object.entries(pkg.scripts ?? {})) {
      if (typeof value !== "string") continue;
      for (const from of acceptedFroms) {
        const fromRel = relPath(root, from);
        if (value.includes(fromRel)) plan.scriptFlags.push({ key, reference: fromRel });
      }
    }
  }

  return plan;
}

/**
 * @param {object} options
 * @param {string} options.root
 * @param {TsWrite[]} options.writes
 * @param {TsConfigEdit[]} options.configEdits
 */
export function applyTsWrites({ root, writes, configEdits }) {
  for (const write of writes) {
    if (!fs.existsSync(write.from))
      throw new Error(`preflight failed: ${relPath(root, write.from)} does not exist`);
    if (fs.existsSync(write.to))
      throw new Error(`preflight failed: ${relPath(root, write.to)} already exists`);
    const tracked = execFileSync("git", ["ls-files", "--", write.from], {
      cwd: root,
      encoding: "utf8",
    });
    if (tracked.trim() === "")
      throw new Error(`preflight failed: ${relPath(root, write.from)} is not tracked by git`);
    try {
      execFileSync("git", ["mv", "--dry-run", write.from, write.to], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "ignore", "pipe"],
      });
    } catch (err) {
      const e = /** @type {{ stderr?: Buffer | string, message?: string }} */ (err);
      const why = String(e.stderr ?? e.message ?? err).trim();
      throw new Error(
        `preflight failed: git mv ${relPath(root, write.from)} ${relPath(root, write.to)}: ${why}`,
      );
    }
  }
  for (const write of writes) {
    execFileSync("git", ["mv", write.from, write.to], {
      cwd: root,
      stdio: ["ignore", "ignore", "pipe"],
    });
  }
  for (const write of writes) fs.writeFileSync(write.to, write.newText);
  if (configEdits.length > 0) {
    const configPath = path.join(root, "tsconfig.json");
    fs.writeFileSync(configPath, applyTextEdits(fs.readFileSync(configPath, "utf8"), configEdits));
  }
}
