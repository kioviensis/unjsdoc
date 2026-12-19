import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

/**
 * Text edit over a JSONC file: a span covering the original string literal
 * (quotes included) and the value it is replaced with.
 */
export interface JsoncEdit {
  start: number;
  end: number;
  from: string;
  to: string;
  raw: string;
}

export interface ScriptValueSpan {
  key: string;
  start: number;
  end: number;
  value: string;
}

export function parseJsoncFile(root: string, name: string): {
  text: string;
  sf: ts.JsonSourceFile;
  errors: string[];
} {
  const filePath = path.join(root, name);
  const text = fs.readFileSync(filePath, "utf8");
  const sf = ts.parseJsonText(filePath, text);
  // parseJsonText reports syntax errors through a parseDiagnostics property the .d.ts does not declare.
  const parseDiagnostics = (sf as ts.JsonSourceFile & { parseDiagnostics: readonly ts.Diagnostic[] })
    .parseDiagnostics;
  const errors = parseDiagnostics.map((diag) => {
    const pos = sf.getLineAndCharacterOfPosition(diag.start ?? 0);
    return `${name}:${pos.line + 1}:${pos.character + 1} TS${diag.code} ${ts.flattenDiagnosticMessageText(diag.messageText, " ")}`;
  });
  return { text, sf, errors };
}

/**
 * Entries from include or files that exactly name fromRel, spelled with or
 * without a leading "./" or as an absolute path.
 */
function* listEntryElements(sf: ts.JsonSourceFile): Generator<ts.StringLiteral> {
  for (const stmt of sf.statements) {
    const obj = stmt.expression;
    if (!ts.isObjectLiteralExpression(obj)) continue;
    for (const prop of obj.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const name = prop.name.getText(sf);
      if (name !== `"include"` && name !== `"files"`) continue;
      if (!ts.isArrayLiteralExpression(prop.initializer)) continue;
      for (const el of prop.initializer.elements)
        if (ts.isStringLiteral(el)) yield el;
    }
  }
}

/** Every string literal inside include or files arrays, in source order. */
export function configListEntries(configText: string): string[] {
  const sf = parseConfigTextCached("tsconfig.json", configText);
  return [...listEntryElements(sf)].map((el) => el.text);
}

export function configEditsFor(
  root: string,
  configText: string,
  fromRel: string,
  targetExt: string,
): JsoncEdit[] {
  const configPath = path.join(root, "tsconfig.json");
  const sf = parseConfigTextCached(configPath, configText);

  const edits: JsoncEdit[] = [];
  for (const el of listEntryElements(sf)) {
    const norm = el.text.startsWith("./") ? el.text.slice(2) : el.text;
    const matches =
      norm === fromRel ||
      (path.isAbsolute(norm) && norm === path.join(root, fromRel)) ||
      (norm.toLowerCase() === fromRel.toLowerCase() &&
        fs.existsSync(path.join(root, norm)));
    if (!matches) continue;
    edits.push({
      start: el.getStart(sf),
      end: el.end,
      from: el.text,
      to: el.text.replace(/\.js$/, targetExt),
      raw: configText.slice(el.getStart(sf), el.end),
    });
  }
  return edits;
}

/**
 * String-literal spans of package.json script values, so script edits can be
 * applied as text splices that preserve comments and formatting.
 */
export function scriptValueSpans(root: string): {
  text: string;
  spans: ScriptValueSpan[];
  errors: string[];
} {
  const parsed = parseJsoncFile(root, "package.json");
  const spans: ScriptValueSpan[] = [];
  for (const stmt of parsed.sf.statements) {
    const obj = stmt.expression;
    if (!ts.isObjectLiteralExpression(obj)) continue;
    for (const prop of obj.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const name = prop.name.getText(parsed.sf);
      if (name !== `"scripts"` && name !== "scripts") continue;
      if (!ts.isObjectLiteralExpression(prop.initializer)) continue;
      for (const el of prop.initializer.properties) {
        if (!ts.isPropertyAssignment(el)) continue;
        if (!ts.isStringLiteral(el.initializer)) continue;
        const keyName = el.name.getText(parsed.sf);
        const key = keyName.startsWith('"') && keyName.endsWith('"')
          ? keyName.slice(1, -1)
          : keyName;
        spans.push({
          key,
          start: el.initializer.getStart(parsed.sf),
          end: el.initializer.end,
          value: el.initializer.text,
        });
      }
    }
  }
  return { text: parsed.text, spans, errors: parsed.errors };
}

export function applyTextEdits(configText: string, edits: JsoncEdit[]): string {
  let out = configText;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    out = out.slice(0, edit.start) + JSON.stringify(edit.to) + out.slice(edit.end);
  }
  return out;
}
const configTextCache = new Map<string, ts.JsonSourceFile>();

/**
 * Parse config text for read-only inspection. Memoized by text content so a
 * run with many candidate rewrites parses each distinct tsconfig once.
 */
export function parseConfigTextCached(configPath: string, configText: string): ts.JsonSourceFile {
  const cached = configTextCache.get(configText);
  if (cached) return cached;
  const sf = ts.parseJsonText(configPath, configText);
  configTextCache.set(configText, sf);
  return sf;
}

export function rootOwnsNoListEntries(configText: string): boolean {
  const sf = parseConfigTextCached("tsconfig.json", configText);
  let ownsList = false;
  let extendsBase = false;
  for (const stmt of sf.statements) {
    const obj = stmt.expression;
    if (!ts.isObjectLiteralExpression(obj)) continue;
    for (const prop of obj.properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const name = prop.name.getText(sf);
      if (name === '"include"' || name === '"files"') ownsList = true;
      if (name === '"extends"') extendsBase = true;
    }
  }
  return extendsBase && !ownsList;
}
