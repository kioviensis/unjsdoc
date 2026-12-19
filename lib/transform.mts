import { Project, SyntaxKind, Node, DiagnosticCategory, ts } from "ts-morph";
import path from "node:path";
import { nodeTypeRoots } from "./node-types.mts";

const IMPORT_TYPE_SPEC_RE = /import\(\s*(["'])([^"'\n]+)\1\s*\)/g;

const SEMANTIC_TAG_KINDS: Record<string, string> = {
  constructor: "cjs-class-pattern",
  this: "this-tag",
  overload: "overload-tag",
  satisfies: "satisfies-tag",
  extends: "extends-tag",
  implements: "implements-tag",
};

export type ResolvedSpec = import("./plan.mts").ResolvedSpec;

export interface Flag {
  kind: string;
  detail?: string;
  at?: number;
}

export interface Splice {
  start: number;
  end: number;
  text: string;
}

export interface ParsedTag {
  tag: string;
  typeText: string | null;
  name: string | null;
  optional: boolean;
  desc: string;
}

export type MaybeTag = ParsedTag | null;

export interface TagInfo {
  start: number;
  end: number;
  text: string;
  tagName: string;
}

export interface DocNodeInfo {
  start: number;
  end: number;
  synthetic: false;
  tags: TagInfo[];
}

export interface DocCommentInfo {
  start: number;
  end: number;
  synthetic: true;
  tags: TagInfo[];
  parsed: ParsedTag[];
}

export type DocInfo = DocNodeInfo | DocCommentInfo;

export interface TransformOptions {
  filePath: string;
  sourceText: string;
  resolveSpec: (spec: string) => ResolvedSpec;
}

export type ClassifiedExternal = {
  external: true;
  unresolved: false;
  internal: false;
  spec: string;
  newSpec: null;
};
export type ClassifiedUnresolved = {
  external: false;
  unresolved: true;
  internal: false;
  spec: string;
  newSpec: null;
};
export type ClassifiedInternal = {
  external: false;
  unresolved: false;
  internal: true;
  spec: null;
  newSpec: string;
};
export type ClassifiedSpec = ClassifiedExternal | ClassifiedUnresolved | ClassifiedInternal;

type FunctionNode =
  | import("ts-morph").FunctionDeclaration
  | import("ts-morph").MethodDeclaration
  | import("ts-morph").ArrowFunction
  | import("ts-morph").FunctionExpression;

function collapseType(text: string): string {
  return text
    .split("\n")
    .map((line) => line.replace(/^\s*\*\s?/, "").trim())
    .filter((line) => line.length > 0)
    .join(" ");
}

function parseTag(raw: string): MaybeTag {
  const match = /^@([\w$.-]+)\s*/.exec(raw);
  if (!match) return null;
  const tag = match[1];
  let rest = raw.slice(match[0].length);
  let typeText = null;
  if (rest.startsWith("{")) {
    let depth = 0;
    let i = 0;
    for (; i < rest.length; i += 1) {
      const ch = rest[i];
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          i += 1;
          break;
        }
      }
    }
    typeText = collapseType(rest.slice(1, i - 1));
    rest = rest.slice(i);
  }
  rest = rest.replace(/^[ \t]+/, "");
  const nameMatch = /^(\[[^\]]+\]|\.\.\.[\w$]+|module:[\w$]+(?:\.[\w$]+)*|[\w$]+(?:\.[\w$]+)*)/.exec(rest);
  let name = null;
  let optional = false;
  if (nameMatch) {
    name = nameMatch[1];
    if (name.startsWith("[")) {
      optional = true;
      name = name.slice(1, -1).trim();
    }
    rest = rest.slice(nameMatch[0].length);
  }
  return { tag, typeText, name, optional, desc: rest.replace(/^[ \t]+/, "").trim() };
}

function splitTags(bodyClean: string): { prose: string; tags: ParsedTag[] } {
  const tags: ParsedTag[] = [];
  const starts = [];
  const boundary = /@[A-Za-z$][\w$.-]*/g;
  let match;
  while ((match = boundary.exec(bodyClean)) !== null) {
    const prev = match.index === 0 ? "" : bodyClean[match.index - 1];
    if (prev === "" || prev === "\n" || prev === " " || prev === "\t")
      starts.push({ index: match.index, tag: match[0] });
  }
  if (starts.length === 0) return { prose: bodyClean.trim(), tags };
  const prose = bodyClean.slice(0, starts[0].index).trim();
  for (let i = 0; i < starts.length; i += 1) {
    const from = starts[i].index + starts[i].tag.length;
    const to = i + 1 < starts.length ? starts[i + 1].index : bodyClean.length;
    tags.push(parseTag(`@${starts[i].tag.slice(1)}${bodyClean.slice(from, to)}`) as ParsedTag);
  }
  return { prose, tags };
}

function matchParen(text: string, from: number): number {
  if (text[from] === ")") return from;
  let depth = 0;
  for (let i = from; i < text.length; i += 1) {
    if (text[i] === "(") depth += 1;
    else if (text[i] === ")") {
      if (depth === 1) return i;
      depth -= 1;
    }
  }
  return -1;
}

function cleanDocBody(body: string): string {
  return body
    .split("\n")
    .map((line) => line.replace(/\r$/, "").replace(/^[ \t]*\*[ \t]?/, ""))
    .join("\n");
}

function parseDocBody(sourceText: string, start: number, end: number): ParsedTag[] {
  const { tags } = splitTags(cleanDocBody(sourceText.slice(start + 3, end - 2)));
  return tags;
}

function stripTagLine(
  sourceText: string,
  tagStart: number,
  tagEnd: number,
  minStart: number,
): { start: number; end: number } {
  let start = tagStart;
  while (start > minStart && /[ \t*]/.test(sourceText[start - 1])) start -= 1;
  if (start > minStart && sourceText[start - 1] === "\n") start += 1;
  return { start, end: tagEnd };
}

function stringLiteralRanges(sf: import("ts-morph").SourceFile): [number, number][] {
  const ranges: [number, number][] = [];
  for (const kind of [
    SyntaxKind.StringLiteral,
    SyntaxKind.TemplateExpression,
    SyntaxKind.NoSubstitutionTemplateLiteral,
  ]) {
    for (const node of sf.getDescendantsOfKind(kind)) ranges.push([node.getStart(), node.getEnd()]);
  }
  return ranges;
}

function inRanges(ranges: [number, number][], start: number): boolean {
  return ranges.some(([from, to]) => start >= from && start < to);
}

function commentRanges(sf: import("ts-morph").SourceFile): [number, number][] {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    ts.LanguageVariant.Standard,
    sf.getFullText(),
  );
  const ranges: [number, number][] = [];
  let token: ts.SyntaxKind;
  while ((token = scanner.scan()) !== ts.SyntaxKind.EndOfFileToken) {
    if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia
    )
      ranges.push([scanner.getTokenStart(), scanner.getTokenEnd()]);
  }
  return ranges;
}

function buildInterface(
  name: string,
  propertyTags: ParsedTag[],
  prose: string,
  formatType: (typeText: string) => string,
): string {
  const lines = [];
  if (prose) lines.push(`/** ${prose.replace(/\r?\n/g, " ")} */`);
  lines.push(`interface ${name} {`);
  for (const tag of propertyTags) {
    if (!tag.name) continue;
    const member = `${tag.name}${tag.optional ? "?" : ""}: ${formatType(tag.typeText ?? "unknown")};`;
    if (tag.desc) lines.push(`  /** ${tag.desc.replace(/\r?\n/g, " ")} */`);
    lines.push(`  ${member}`);
  }
  lines.push("}");
  return lines.join("\n");
}

export interface CoreOptions {
  filePath: string;
  sourceText: string;
  resolveSpec: (spec: string) => ResolvedSpec;
  formatInternalSpec: (fromFile: string, resolvedFile: string) => string;
}

function mtsInternalSpec(fromFile: string, resolvedFile: string): string {
  const relPath = path.relative(path.dirname(fromFile), resolvedFile).split(path.sep).join("/");
  return relPath.startsWith(".") ? relPath : `./${relPath}`;
}

/**
 * Syntax transform shared by the .mts and .ts modes. Converts JSDoc comments
 * into syntax, require calls into imports, and module.exports into export
 * statements. Runs no compile check of its own.
 */
let sharedParseProject: Project | null = null;
let sharedProbeProject: Project | null = null;

function parseProjectInstance(): Project {
  if (!sharedParseProject) sharedParseProject = new Project({ compilerOptions: { allowJs: true } });
  return sharedParseProject;
}

function probeProjectInstance(): Project {
  if (!sharedProbeProject) {
    sharedProbeProject = new Project({
      compilerOptions: {
        allowJs: false,
        noImplicitAny: true,
        strict: true,
        types: ["node"],
        typeRoots: nodeTypeRoots(),
        noEmit: true,
        allowImportingTsExtensions: true,
      },
    });
  }
  return sharedProbeProject;
}

export function transformSyntaxCore({
  filePath,
  sourceText,
  resolveSpec,
  formatInternalSpec,
}: CoreOptions): { newText: string; flags: Flag[] } {
  const project = parseProjectInstance();
  const sf = project.createSourceFile(filePath, sourceText, { overwrite: true });

  const splices: Splice[] = [];
  const flags = [];

  const push: (start: number, end: number, text: string) => void = (start, end, text) => {
    splices.push({ start, end, text });
  };

  const owned: [number, number][] = [];

  const handledRequireCalls: Set<import("ts-morph").Node> = new Set();

  const flaggedRequireCalls: Set<import("ts-morph").Node> = new Set();

  const stringRanges = stringLiteralRanges(sf);
  const comments = commentRanges(sf);
  const inCommentInterior = (pos: number) =>
    comments.some(([from, to]) => pos > from && pos < to);

  const classifySpec = (spec: string): ClassifiedSpec => {
    const resolved = resolveSpec(spec);
    if (resolved.external)
      return { external: true, unresolved: false, internal: false, spec, newSpec: null };
    if (resolved.unresolved)
      return { external: false, unresolved: true, internal: false, spec, newSpec: null };
    if (resolved.file.endsWith(".d.ts")) {
      return { external: true, unresolved: false, internal: false, spec, newSpec: null };
    }
    if (resolved.file.endsWith(".json")) {
      flags.push({ kind: "json-require", detail: spec });
      return { external: true, unresolved: false, internal: false, spec, newSpec: null };
    }
    if (resolved.file.endsWith(".js")) {
      flags.push({ kind: "dependency-not-migrated", detail: spec });
      return { external: false, unresolved: true, internal: false, spec, newSpec: null };
    }
    return {
      external: false,
      unresolved: false,
      internal: true,
      spec: null,
      newSpec: formatInternalSpec(filePath, resolved.file),
    };
  };

  const inlineType = (text: string): string => {
    if (/function\s*\(/.test(text))
      flags.push({ kind: "jsdoc-type-syntax", detail: text.slice(0, 60) });
    return text.replace(IMPORT_TYPE_SPEC_RE, (whole, quote: string, spec: string) => {
      const cls = classifySpec(spec);
      if (cls.internal) return `import(${quote}${cls.newSpec}${quote})`;
      return whole;
    });
  };

  let scan = 0;
  while ((scan = sourceText.indexOf("/**", scan)) !== -1) {
    const closeIdx = sourceText.indexOf("*/", scan);
    if (closeIdx === -1) break;
    if (inRanges(stringRanges, scan) || inCommentInterior(scan)) {
      scan += 3;
      continue;
    }
    {
      const bodyClean = cleanDocBody(sourceText.slice(scan + 3, closeIdx));
      const { prose, tags } = splitTags(bodyClean);
      const typedefTags = tags.filter((t) => t !== null && t.tag === "typedef");
      const propertyTags = tags.filter((t) => t !== null && t.tag === "property");
      const enumTag = tags.find((t) => t !== null && t.tag === "enum");
      const typeTags = tags.filter((t) => t !== null && t.tag === "type");

      if (typedefTags.length === 0) {
        for (const t of tags) {
          const kind = SEMANTIC_TAG_KINDS[t.tag];
          if (kind)
            flags.push({
              kind,
              detail: [t.typeText, t.name].filter(Boolean).join(" ") || undefined,
              at: scan,
            });
        }
      }

      if (enumTag) flags.push({ kind: "enum", at: scan });
      else if (typedefTags.length > 0) {
        const other = tags.filter((t) => t !== null && t.tag !== "typedef" && t.tag !== "property");
        if (typedefTags.length > 1 || other.length > 0)
          flags.push({ kind: "mixed-typedef-doc", at: scan });
        else {
          const tag = typedefTags[0];
          const name = tag.name ?? "";
          if (name.startsWith("module:") || name.includes("."))
            flags.push({ kind: "qualified-typedef", at: scan, detail: name });
          else if (!tag.typeText) flags.push({ kind: "typedef-missing-type", at: scan });
          else if (tag.typeText.startsWith("Object<"))
            flags.push({ kind: "typedef-index-signature", at: scan, detail: tag.typeText });
          else if (
            (tag.typeText === "object" || tag.typeText === "Object") &&
            propertyTags.length > 0
          ) {
            const untypedProps = propertyTags.filter(
              (t) => t.name && !t.name.includes(".") && !t.typeText,
            );
            const dottedProps = propertyTags.filter((t) => t.name && t.name.includes("."));
            if (untypedProps.length > 0 || dottedProps.length > 0) {
              for (const t of untypedProps)
                flags.push({ kind: "property-missing-type", at: scan, detail: t.name ?? undefined });
              for (const t of dottedProps)
                flags.push({ kind: "property-dotted", at: scan, detail: t.name ?? undefined });
            } else {
              push(scan, closeIdx + 2, buildInterface(name, propertyTags, prose, inlineType));
              owned.push([scan, closeIdx + 2]);
            }
          } else {
            const decl = `type ${name} = ${inlineType(tag.typeText)};`;
            push(scan, closeIdx + 2, prose ? `/** ${prose.replace(/\r?\n/g, " ")} */\n${decl}` : decl);
            owned.push([scan, closeIdx + 2]);
          }
        }
      } else if (typeTags.length === 1 && tags.length === 1 && !typeTags[0].typeText) {
        flags.push({ kind: "type-missing-type", at: scan });
      } else if (typeTags.length === 1 && tags.length === 1) {
        const after = closeIdx + 2;
        const sameLine = (/^[ \t]*/.exec(sourceText.slice(after)) ?? [""])[0].length;
        const next = sourceText[after + sameLine];
        if (next === "(") {
          const open = after + sameLine;
          const close = matchParen(sourceText, open);
          if (close === -1) flags.push({ kind: "cast-unbalanced", at: scan });
          else {
            push(scan, after, "");
            const follower = (/\S/.exec(sourceText.slice(close + 1)) ?? [""])[0];
            // A trailing "(", "[", ".", or "`" would extend the type when the as goes outside, so those casts keep it inside the parens.
            if (["(", "[", ".", "`"].includes(follower))
              push(close, close + 1, ` as ${inlineType(typeTags[0].typeText ?? "null")})`);
            else push(close, close + 1, `) as ${inlineType(typeTags[0].typeText ?? "null")}`);
            owned.push([scan, after]);
          }
        } else {
          const rest = sourceText.slice(after);
          const gap = (/^[ \t\r\n]*/.exec(rest) ?? [""])[0];
          const sticky = /\b(const|let|var)\s+([A-Za-z_$][\w$]*|\{[^}]*\})/.exec(
            rest.slice(gap.length),
          );
          if (sticky && sticky.index === 0) {
            const insertAt = after + gap.length + sticky[0].length;
            const isMultiDecl = /^\s*,/.test(sourceText.slice(insertAt));
            if (isMultiDecl) flags.push({ kind: "annotation-multi-declarator", at: scan });
            else {
              push(insertAt, insertAt, `: ${inlineType(typeTags[0].typeText ?? "null")}`);
              push(scan, after, "");
              owned.push([scan, after]);
            }
          } else {
            flags.push({
              kind: "type-tag-orphan",
              detail: typeTags[0].typeText ?? undefined,
              at: scan,
            });
          }
        }
      }
    }
    scan = closeIdx + 2;
  }

  const isInOwned = (startPos: number) =>
    owned.some(([from, to]) => startPos >= from && startPos < to);

  for (const vs of sf.getVariableStatements()) {
    if (vs.getParent().getKind() !== SyntaxKind.SourceFile) continue;
    const decls = vs.getDeclarations();
    if (decls.length !== 1) continue;
    const decl = decls[0];
    const init = decl.getInitializer();
    if (!init || !Node.isCallExpression(init) || init.getExpression().getText() !== "require")
      continue;
    const call = init;
    const arg = call.getArguments()[0];
    if (!arg || !Node.isStringLiteral(arg)) {
      flags.push({ kind: "computed-require", detail: call.getText().slice(0, 60) });
      flaggedRequireCalls.add(call);
      continue;
    }
    handledRequireCalls.add(call);
    const spec = arg.getLiteralValue();
    const cls = classifySpec(spec);
    if (cls.unresolved) continue;
    const nameNode = decl.getNameNode();
    let stmt = null;
    if (nameNode.getKind() === SyntaxKind.Identifier) {
      const name = nameNode.getText();
      stmt = cls.internal
        ? `import * as ${name} from "${cls.newSpec}";`
        : `import ${name} from "${spec}";`;
    } else if (Node.isObjectBindingPattern(nameNode)) {
      const elements = nameNode.getElements();
      const parts = [];
      let ok = true;
      for (const el of elements) {
        if (!Node.isBindingElement(el) || el.getDotDotDotToken()) {
          ok = false;
          break;
        }
        const bound = el.getNameNode();
        const propName = el.getPropertyNameNode();
        if (bound.getKind() !== SyntaxKind.Identifier) {
          ok = false;
          break;
        }
        parts.push(propName ? `${propName.getText()} as ${bound.getText()}` : bound.getText());
      }
      if (!ok) {
        flags.push({ kind: "unsupported-import-binding", detail: vs.getText().slice(0, 60) });
        continue;
      }
      stmt = `import { ${parts.join(", ")} } from "${cls.internal ? cls.newSpec : spec}";`;
    } else {
      flags.push({ kind: "unsupported-import-binding", detail: vs.getText().slice(0, 60) });
      continue;
    }
    push(vs.getStart(), vs.getEnd(), stmt);
  }

  const convertExports = () => {
    let moduleExportsCount = 0;
    for (const st of sf.getStatements()) {
      if (!Node.isExpressionStatement(st)) continue;
      const expr = st.getExpression();
      if (!Node.isBinaryExpression(expr)) continue;
      const bin = expr;
      if (bin.getLeft().getText() !== "module.exports") continue;
      moduleExportsCount += 1;
      if (bin.getOperatorToken().getText() !== "=") {
        flags.push({ kind: "module-exports-operator", detail: bin.getOperatorToken().getText() });
        continue;
      }
      const right = bin.getRight();
      if (!Node.isObjectLiteralExpression(right)) {
        flags.push({ kind: "module-exports-shape", detail: right.getText().slice(0, 60) });
        continue;
      }
      const stmtStart = st.getStart();
      const stmtEnd = st.getEnd();
      const inner = splices.filter((s) => s.start >= stmtStart && s.end <= stmtEnd);
      const buildHoisted = (init: import("ts-morph").Node): string => {
        const start = init.getStart();
        const end = init.getEnd();
        const sub = inner
          .filter((s) => s.start >= start && s.end <= end)
          .sort((a, b) => b.start - a.start);
        let text = init.getText();
        for (const s of sub)
          text = text.slice(0, s.start - start) + s.text + text.slice(s.end - start);
        return text;
      };
      const hoisted = [];
      const names = [];
      let ok = true;
      for (const prop of right.getProperties()) {
        if (Node.isShorthandPropertyAssignment(prop)) {
          names.push(prop.getName());
        } else if (Node.isPropertyAssignment(prop)) {
          const nameNode = prop.getNameNode();
          const exportName = nameNode.getText();
          if (/^[A-Za-z_$][\w$]*$/.test(exportName) !== true) {
            ok = false;
            break;
          }
          const init = Node.isPropertyAssignment(prop) ? prop.getInitializer() : prop;
          if (!init) {
            ok = false;
            break;
          }
          const initKind = init.getKind();
          if (initKind === SyntaxKind.Identifier) {
            names.push(
              init.getText() === exportName ? exportName : `${init.getText()} as ${exportName}`,
            );
          } else if (initKind === SyntaxKind.FunctionExpression) {
            const fnName = (init as import("ts-morph").FunctionExpression).getName();
            if (!fnName) {
              ok = false;
              break;
            }
            hoisted.push(`${buildHoisted(init)};`);
            names.push(fnName === exportName ? exportName : `${fnName} as ${exportName}`);
          } else if (initKind === SyntaxKind.ArrowFunction) {
            hoisted.push(`const ${exportName} = ${buildHoisted(init)};`);
            names.push(exportName);
          } else {
            ok = false;
            break;
          }
        } else {
          ok = false;
          break;
        }
      }
      if (moduleExportsCount > 1) flags.push({ kind: "multiple-module-exports" });
      if (!ok) {
        flags.push({ kind: "module-exports-shape", detail: st.getText().slice(0, 60) });
        continue;
      }
      for (let i = splices.length - 1; i >= 0; i -= 1) {
        if (splices[i].start >= stmtStart && splices[i].end <= stmtEnd) splices.splice(i, 1);
      }
      const exportStmt = `export { ${names.join(", ")} };`;
      push(stmtStart, stmtEnd, [...hoisted, exportStmt].join("\n"));
    }
  };

  const normalizeDoc = (doc: import("ts-morph").JSDoc): DocNodeInfo => ({
    start: doc.getStart(),
    end: doc.getEnd(),
    synthetic: false,
    tags: doc.getTags().map((t) => ({
      start: t.getStart(),
      end: t.getEnd(),
      text: t.getText(),
      tagName: t.getTagName(),
    })),
  });

  const docFromComment = (
    node: import("ts-morph").VariableStatement | import("ts-morph").PropertyAssignment,
  ): DocCommentInfo | null => {
    const ranges = node.getLeadingCommentRanges();
    const jsdocRange = [...ranges].reverse().find((r) => r.getText().startsWith("/**"));
    if (!jsdocRange) return null;
    const commentText = jsdocRange.getText();
    const { tags } = splitTags(cleanDocBody(commentText.slice(3, -2)));
    const parsedTags = tags.filter((t) => t !== null);
    const commentStart = jsdocRange.getPos();
    return {
      start: commentStart,
      end: commentStart + commentText.length,
      synthetic: true,
      tags: parsedTags.map((t) => ({ start: 0, end: 0, tagName: t.tag, text: `@${t.tag}` })),
      parsed: parsedTags,
    };
  };

  const docSource = (fnNode: FunctionNode): DocInfo[] => {
    if (fnNode.getJsDocs && fnNode.getJsDocs().length > 0)
      return fnNode.getJsDocs().map(normalizeDoc);
    const parent = fnNode.getParent();
    if (parent && parent.getKind() === SyntaxKind.VariableDeclaration) {
      const owner = parent.getParent()?.getParent();
      if (owner && Node.isVariableStatement(owner) && owner.getJsDocs().length > 0)
        return owner.getJsDocs().map(normalizeDoc);
    }
    if (parent && parent.getKind() === SyntaxKind.PropertyAssignment) {
      const fromComment = docFromComment(parent as import("ts-morph").PropertyAssignment);
      if (fromComment) return [fromComment];
    }
    return [];
  };

  const processFunction = (fnNode: FunctionNode) => {
    if (fnNode.getKind() === SyntaxKind.ArrowFunction && fnNode.getParameters().length > 0) {
      if (sourceText[fnNode.getStart()] !== "(") {
        flags.push({ kind: "arrow-paren-required", detail: fnNode.getText().slice(0, 40) });
        return;
      }
    }
    const docs = docSource(fnNode);
    if (docs.length === 0) return;
    const doc = docs[docs.length - 1];
    if (isInOwned(doc.start)) return;
    const parsed: ParsedTag[] = doc.synthetic
      ? doc.parsed
      : parseDocBody(sourceText, doc.start, doc.end);
    const paramTags = parsed.filter((t) => t !== null && t.tag === "param");
    const returnsTag = parsed.find(
      (t) => t !== null && (t.tag === "returns" || t.tag === "return"),
    );
    const templateTags = parsed.filter((t) => t !== null && t.tag === "template");
    if (paramTags.length === 0 && !returnsTag && templateTags.length === 0) return;

    const direct: Map<string, ParsedTag> = new Map();

    const sub: Map<
      string,
      { path: string; typeText: string | null; optional: boolean; desc: string }[]
    > = new Map();
    for (const tag of paramTags) {
      if (!tag.name) continue;
      if (tag.name === "this") {
        flags.push({ kind: "this-param", detail: fnNode.getText().slice(0, 40) });
        continue;
      }
      if (tag.name.startsWith("...")) {
        const root = tag.name.slice(3);
        direct.set(root, { ...tag, name: root });
        continue;
      }
      if (tag.name.includes(".")) {
        const [root, ...rest] = tag.name.split(".");
        let subList = sub.get(root);
        if (!subList) {
          subList = [];
          sub.set(root, subList);
        }
        subList.push({
          path: rest.join("."),
          typeText: tag.typeText,
          optional: tag.optional,
          desc: tag.desc,
        });
      } else {
        direct.set(tag.name, tag);
      }
    }

    let lastParamEnd = null;
    for (const param of fnNode.getParameters()) {
      const nameNode = param.getNameNode();
      if (nameNode.getKind() !== SyntaxKind.Identifier) {
        if (sub.size > 0 || direct.size > 0)
          flags.push({ kind: "destructured-param-typed", detail: param.getText().slice(0, 40) });
        lastParamEnd = param.getEnd();
        continue;
      }
      const name = nameNode.getText();
      const tag = direct.get(name);
      const subTags = sub.get(name);
      lastParamEnd = param.getEnd();
      if (
        subTags &&
        subTags.length > 0 &&
        tag &&
        tag.typeText &&
        tag.typeText !== "object" &&
        tag.typeText !== "Object"
      ) {
        flags.push({ kind: "param-shape-conflict", detail: name });
        continue;
      }
      let annotation = null;
      if (subTags && subTags.length > 0) {
        const members: string[] = [];
        let allTyped = true;
        for (const t of subTags) {
          if (!t.typeText) {
            allTyped = false;
            flags.push({ kind: "subtags-without-type", detail: `${name}.${t.path}` });
            continue;
          }
          members.push(`${t.path}${t.optional ? "?" : ""}: ${inlineType(t.typeText)}`);
        }
        annotation = allTyped ? `{ ${members.join(", ")} }` : null;
      } else if (tag && tag.typeText) {
        if (param.getDotDotDotToken() && tag.typeText.startsWith("..."))
          annotation = `${inlineType(tag.typeText.slice(3))}[]`;
        else if (!param.getDotDotDotToken() && tag.typeText.startsWith("...")) {
          flags.push({ kind: "param-shape-conflict", detail: name });
        } else annotation = inlineType(tag.typeText);
      }
      if (annotation) {
        const optional = tag && tag.optional && !param.getInitializer();
        push(nameNode.getEnd(), nameNode.getEnd(), `${optional ? "?" : ""}: ${annotation}`);
      }
    }

    if (returnsTag && returnsTag.typeText) {
      const searchFrom = lastParamEnd ?? fnNode.getStart();
      const closeParen = matchParen(sourceText, searchFrom);
      if (closeParen === -1)
        flags.push({ kind: "return-unbalanced", detail: fnNode.getText().slice(0, 40) });
      else push(closeParen + 1, closeParen + 1, `: ${inlineType(returnsTag.typeText)}`);
    }

    if (templateTags.length > 0) {
      const nameNode = "getNameNode" in fnNode ? fnNode.getNameNode() : undefined;
      if (!nameNode || fnNode.getKind() === SyntaxKind.ArrowFunction) {
        flags.push({ kind: "template-on-arrow", detail: fnNode.getText().slice(0, 40) });
      } else {
        const params = templateTags
          .map((t) => {
            if (t.typeText && t.name) return `${t.name} extends ${inlineType(t.typeText)}`;
            return t.name;
          })
          .join(", ");
        push(nameNode.getEnd(), nameNode.getEnd(), `<${params}>`);
      }
    }

    const consumedKinds = new Set(["param", "returns", "return", "template"]);
    const consumedCount = parsed.filter((t) => t !== null && consumedKinds.has(t.tag)).length;
    if (consumedCount > 0) {
      if (doc.synthetic) {
        push(doc.start, doc.end, "");
      } else {
        const allTags = doc.tags;
        const consumed = allTags.filter((tag) => consumedKinds.has(tag.tagName));
        const docStart = doc.start;
        const docEnd = doc.end;
        const lineStartOf = (pos: number) => stripTagLine(sourceText, pos, pos, docStart + 3).start;
        const ranges = [];
        let collapsed = false;
        for (let i = 0; i < consumed.length; i += 1) {
          const node = consumed[i];
          const nextAny = allTags.find((n) => n.start > node.start);
          const s = lineStartOf(node.start);
          const e = nextAny ? lineStartOf(nextAny.start) : docEnd - 2;
          if (e <= s) {
            collapsed = true;
            break;
          }
          ranges.push([s, e]);
        }
        if (collapsed) push(docStart, docEnd, "");
        else for (const [s, e] of ranges) push(s, e, "");
      }
    }
  };

  sf.forEachDescendant((node) => {
    const kind = node.getKind();
    if (kind === SyntaxKind.FunctionDeclaration || kind === SyntaxKind.MethodDeclaration) {
      processFunction(node as FunctionNode);
    } else if (kind === SyntaxKind.ArrowFunction || kind === SyntaxKind.FunctionExpression) {
      const parent = node.getParent();
      if (
        parent &&
        (parent.getKind() === SyntaxKind.VariableDeclaration ||
          parent.getKind() === SyntaxKind.PropertyAssignment)
      ) {
        processFunction(node as FunctionNode);
      }
    }
  });

  convertExports();

  for (const node of sf.getDescendantsOfKind(SyntaxKind.BinaryExpression)) {
    if (node.getOperatorToken().getKind() !== SyntaxKind.EqualsToken) continue;
    const left = node.getLeft();
    if (!/\.prototype\./.test(left.getText())) continue;
    flags.push({
      kind: "cjs-class-pattern",
      detail: `${left.getText().slice(0, 60)} = ...`,
    });
  }
  for (const kind of [
    SyntaxKind.Constructor,
    SyntaxKind.GetAccessor,
    SyntaxKind.SetAccessor,
  ]) {
    for (const node of sf.getDescendantsOfKind(kind)) {
      const withDocs = node as import("ts-morph").Node & {
        getJsDocs?: () => import("ts-morph").JSDoc[];
      };
      if (!withDocs.getJsDocs || withDocs.getJsDocs().length === 0) continue;
      flags.push({ kind: "constructor-accessor-jsdoc", detail: node.getText().slice(0, 40) });
    }
  }

  for (const node of sf.getDescendantsOfKind(SyntaxKind.Identifier)) {
    if (node.getText() === "__dirname") push(node.getStart(), node.getEnd(), "import.meta.dirname");
    else if (node.getText() === "__filename")
      push(node.getStart(), node.getEnd(), "import.meta.filename");
    else if (
      node.getText() === "require" ||
      node.getText() === "module" ||
      node.getText() === "exports"
    ) {
      const parent = node.getParent();
      if (node.getText() === "require") {
        if (Node.isCallExpression(parent) && parent.getExpression() === node) {
          if (!handledRequireCalls.has(parent) && !flaggedRequireCalls.has(parent)) {
            const arg = parent.getArguments()[0];
            flags.push({
              kind: Node.isStringLiteral(arg ?? {}) ? "lazy-require" : "computed-require",
              detail: parent.getText().slice(0, 60),
            });
          }
        } else if (Node.isPropertyAccessExpression(parent) && parent.getExpression() === node) {
          flags.push({ kind: "require-property", detail: parent.getText() });
        } else if (!Node.isPropertyAccessExpression(parent)) {
          flags.push({ kind: "residual-require", detail: parent.getText().slice(0, 60) });
        }
      } else if (node.getText() === "module" || node.getText() === "exports") {
        const parent = node.getParent();
        if (parent && Node.isPropertyAccessExpression(parent) && parent.getExpression() === node) {
          if (parent.getText() !== "module.exports")
            flags.push({ kind: "residual-module", detail: parent.getText() });
        }
      }
    }
  }

  const sorted = [...splices].sort((a, b) => a.start - b.start);
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i].start < sorted[i - 1].end)
      flags.push({ kind: "splice-overlap", detail: `${sorted[i - 1].start}..${sorted[i].start}` });
  }
  let out = sourceText;
  for (const s of [...sorted].reverse()) out = out.slice(0, s.start) + s.text + out.slice(s.end);
  project.removeSourceFile(sf);

  out = out.replace(/^[ \t]*\/\/ @ts-check[ \t]*\r?\n/gm, "");
  out = out.replace(/\n[ \t]*\/\/ @ts-check[ \t]*(?=\n|$)/g, "");
  out = out.replace(/\/\*\*[ \t]*\*\/\n?/g, "");
  out = out.replace(/\/\*\*\*\/\n?/g, "");
  out = out.replace(/\/\*\*\s*\n\s*\*\/\n?/g, "");

  return { newText: out, flags };
}

/**
 * Full .mts transform: the shared syntax transform plus the per-file strictness
 * probe.
 */
export function transformFile({ filePath, sourceText, resolveSpec }: TransformOptions): {
  newText: string;
  flags: Flag[];
} {
  const { newText: out, flags } = transformSyntaxCore({
    filePath,
    sourceText,
    resolveSpec,
    formatInternalSpec: mtsInternalSpec,
  });

  const check = probeProjectInstance();
  const checkFile = check.createSourceFile(filePath.replace(/\.js$/, ".mts"), out, {
    overwrite: true,
  });
  for (const diag of checkFile.getPreEmitDiagnostics()) {
    if (diag.getCategory() !== DiagnosticCategory.Error) continue;
    const code = diag.getCode();
    const messageText = diag.getMessageText();
    const message = typeof messageText === "string" ? messageText : messageText.getMessageText();
    if (code === 2307 && /^Cannot find module '\./.test(message)) continue;
    // A relative .js import resolves on disk but the isolated probe compiles TypeScript only, so it can never have declarations there.
    if (code === 7016 && /^Could not find a declaration file for module '\./.test(message))
      continue;
    flags.push({
      kind: "residual-typing",
      detail: `TS${code} ${message.slice(0, 90)}`,
    });
  }
  check.removeSourceFile(checkFile);

  return { newText: out, flags };
}
