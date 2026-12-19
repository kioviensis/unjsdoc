import fs from "node:fs";
import path from "node:path";

/**
 * Path-comparison helpers. TypeScript reports file names with forward slashes on
 * every platform, while `path.resolve` and `fs` use the platform separator, so
 * every cross-boundary compare must go through one convention: forward slashes.
 */
export function toComparePath(p: string): string {
  return p.replace(/\\/g, "/");
}

export function isInsideRoot(root: string, file: string): boolean {
  const r = toComparePath(root).replace(/\/+$/, "");
  const f = toComparePath(file);
  return f === r || f.startsWith(`${r}/`);
}

export function hasNodeModulesSegment(file: string): boolean {
  return toComparePath(file).includes("/node_modules/");
}

export function relPath(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join("/");
}

function pathToRegExp(abs: string): RegExp {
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
 * Replace every occurrence of fromRel that stands as a whole path token, so
 * "lib/leaf.js" matches "node lib/leaf.js" and "node ./lib/leaf.js" but never
 * "node lib/leaf.jsx" or "cp lib/leaf.js.bak". Returns null when nothing
 * matched.
 */
export function replaceScriptPath(text: string, fromRel: string, toRel: string): string | null {
  let out = "";
  let i = 0;
  let replaced = false;
  for (;;) {
    const idx = text.indexOf(fromRel, i);
    if (idx === -1) {
      out += text.slice(i);
      break;
    }
    let start = idx;
    while (start > 0 && (text[start - 1] === "/" || text[start - 1] === ".")) start -= 1;
    const startOk = start === 0 || !/[A-Za-z0-9_$-]/.test(text[start - 1]);
    const after = idx + fromRel.length;
    const endOk = after >= text.length || !/[A-Za-z0-9._$-]/.test(text[after]);
    if (startOk && endOk) {
      out += text.slice(i, idx) + toRel;
      i = after;
      replaced = true;
    } else {
      out += text.slice(i, idx + 1);
      i = idx + 1;
    }
  }
  return replaced ? out : null;
}

/** True when text references fromRel as a whole path token. */
export function hasScriptPathToken(text: string, fromRel: string): boolean {
  return replaceScriptPath(text, fromRel, fromRel) !== null;
}

/**
 * Matches a tsconfig include or files entry: directories match everything
 * below them, `**` and `*` keep their gitignore-style meaning.
 */
export function includeMatcher(pattern: string, root: string): RegExp {
  const abs = path.isAbsolute(pattern) ? pattern : path.join(root, pattern);
  const posix = toComparePath(abs);
  if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
    return new RegExp(`^${posix.replace(/[.+^${}()|[\]\\]/g, "\\$&")}/.+$`);
  }
  return pathToRegExp(posix);
}

