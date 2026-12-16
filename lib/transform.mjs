import { Project, SyntaxKind, Node } from "ts-morph";
import path from "node:path";
import { nodeTypeRoots } from "./node-types.mts";

const RESIDUAL_CODES = new Set([7005, 7006, 7008, 7010, 7022, 7023, 2304, 2552, 2582]);

/**
 * @typedef {import("./plan.mjs").ResolvedSpec} ResolvedSpec
 */

/**
 * @typedef {object} Flag
 * @property {string} kind
 * @property {string} [detail]
 * @property {number} [at]
 */

/**
 * @typedef {object} Splice
 * @property {number} start
 * @property {number} end
 * @property {string} text
 */

/**
 * @typedef {object} ParsedTag
 * @property {string} tag
 * @property {string | null} typeText
 * @property {string | null} name
 * @property {boolean} optional
 * @property {string} desc
 * @typedef {ParsedTag | null} MaybeTag
 */

/**
 * @typedef {object} TagInfo
 * @property {number} start
 * @property {number} end
 * @property {string} text
 * @property {string} tagName
 */

/**
 * @typedef {object} DocNodeInfo
 * @property {number} start
 * @property {number} end
 * @property {false} synthetic
 * @property {TagInfo[]} tags
 */

/**
 * @typedef {object} DocCommentInfo
 * @property {number} start
 * @property {number} end
 * @property {true} synthetic
 * @property {TagInfo[]} tags
 * @property {ParsedTag[]} parsed
 */

/** @typedef {DocNodeInfo | DocCommentInfo} DocInfo */

/**
 * @typedef {object} TransformOptions
 * @property {string} filePath
 * @property {string} sourceText
 * @property {(spec: string) => ResolvedSpec} resolveSpec
 */

/**
 * @typedef {{ external: true, unresolved: false, internal: false, spec: string, newSpec: null }} ClassifiedExternal
 * @typedef {{ external: false, unresolved: true, internal: false, spec: string, newSpec: null }} ClassifiedUnresolved
 * @typedef {{ external: false, unresolved: false, internal: true, spec: null, newSpec: string }} ClassifiedInternal
 * @typedef {ClassifiedExternal | ClassifiedUnresolved | ClassifiedInternal} ClassifiedSpec
 */

/** @param {string} text @returns {string} */
function collapseType(text) {
  return text
    .split("\n")
    .map((line) => line.replace(/^\s*\*\s?/, "").trim())
    .filter((line) => line.length > 0)
    .join(" ");
}

/** @param {string} raw @returns {MaybeTag} */
function parseTag(raw) {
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
  const nameMatch = /^(\[[^\]]+\]|\.\.\.[\w$]+|[\w$]+(?:\.[\w$]+)*)/.exec(rest);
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

/**
 * @param {string} bodyClean
 * @returns {{ prose: string, tags: ParsedTag[] }}
 */
function splitTags(bodyClean) {
  /** @type {ParsedTag[]} */
  const tags = [];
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
    tags.push(
      /** @type {ParsedTag} */ (parseTag(`@${starts[i].tag.slice(1)}${bodyClean.slice(from, to)}`)),
    );
  }
  return { prose, tags };
}

/** @param {string} text @param {number} from @returns {number} */
function matchParen(text, from) {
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

/** @param {{ getText: () => string }} tag @returns {string} */
function normalizeTagNodeText(tag) {
  return tag
    .getText()
    .split("\n")
    .map((line) => line.replace(/^\s*\*\s?/, ""))
    .join("\n");
}

/**
 * @param {string} sourceText
 * @param {number} tagStart
 * @param {number} tagEnd
 * @param {number} minStart
 * @returns {{ start: number, end: number }}
 */
function stripTagLine(sourceText, tagStart, tagEnd, minStart) {
  let start = tagStart;
  while (start > minStart && /[ \t*]/.test(sourceText[start - 1])) start -= 1;
  if (start > minStart && sourceText[start - 1] === "\n") start += 1;
  return { start, end: tagEnd };
}

/** @param {import("ts-morph").SourceFile} sf @returns {[number, number][]} */
function stringLiteralRanges(sf) {
  /** @type {[number, number][]} */
  const ranges = [];
  for (const kind of [
    SyntaxKind.StringLiteral,
    SyntaxKind.TemplateExpression,
    SyntaxKind.NoSubstitutionTemplateLiteral,
  ]) {
    for (const node of sf.getDescendantsOfKind(kind)) ranges.push([node.getStart(), node.getEnd()]);
  }
  return ranges;
}

/** @param {[number, number][]} ranges @param {number} start @returns {boolean} */
function inRanges(ranges, start) {
  return ranges.some(([from, to]) => start >= from && start < to);
}

/**
 * @param {string} name
 * @param {ParsedTag[]} propertyTags
 * @param {string} prose
 * @returns {string}
 */
function buildInterface(name, propertyTags, prose) {
  const lines = [];
  if (prose) lines.push(`/** ${prose.replace(/\n/g, " ")} */`);
  lines.push(`interface ${name} {`);
  for (const tag of propertyTags) {
    if (!tag.name) continue;
    if (tag.name.includes(".")) continue;
    const member = `${tag.name}${tag.optional ? "?" : ""}: ${tag.typeText ?? "unknown"};`;
    if (tag.desc) lines.push(`  /** ${tag.desc.replace(/\n/g, " ")} */`);
    lines.push(`  ${member}`);
  }
  lines.push("}");
  return lines.join("\n");
}

/**
 * @typedef {object} CoreOptions
 * @property {string} filePath
 * @property {string} sourceText
 * @property {(spec: string) => ResolvedSpec} resolveSpec
 * @property {(fromFile: string, resolvedFile: string) => string} formatInternalSpec
 */

/** @param {string} fromFile @param {string} resolvedFile @returns {string} */
function mtsInternalSpec(fromFile, resolvedFile) {
  const relPath = path.relative(path.dirname(fromFile), resolvedFile).split(path.sep).join("/");
  return relPath.startsWith(".") ? relPath : `./${relPath}`;
}

/**
 * Syntax transform shared by the .mts and .ts modes. Converts JSDoc comments
 * into syntax, require calls into imports, and module.exports into export
 * statements. Runs no compile check of its own.
 * @param {CoreOptions} options
 * @returns {{ newText: string, flags: Flag[] }}
 */
export function transformSyntaxCore({ filePath, sourceText, resolveSpec, formatInternalSpec }) {
  const project = new Project({ compilerOptions: { allowJs: true } });
  const sf = project.createSourceFile(filePath, sourceText, { overwrite: true });
  /** @type {Splice[]} */
  const splices = [];
  const flags = [];
  /** @type {(start: number, end: number, text: string) => void} */
  const push = (start, end, text) => {
    splices.push({ start, end, text });
  };
  /** @type {[number, number][]} */
  const owned = [];
  /** @type {Set<import("ts-morph").Node>} */
  const handledRequireCalls = new Set();
  /** @type {Set<import("ts-morph").Node>} */
  const flaggedRequireCalls = new Set();

  const stringRanges = stringLiteralRanges(sf);

  let scan = 0;
  while ((scan = sourceText.indexOf("/**", scan)) !== -1) {
    const closeIdx = sourceText.indexOf("*/", scan);
    if (closeIdx === -1) break;
    if (!inRanges(stringRanges, scan)) {
      const body = sourceText.slice(scan + 3, closeIdx);
      const bodyClean = body
        .split("\n")
        .map((line) => line.replace(/^[ \t]*\*[ \t]?/, ""))
        .join("\n");
      const { prose, tags } = splitTags(bodyClean);
      const typedefTags = tags.filter((t) => t !== null && t.tag === "typedef");
      const propertyTags = tags.filter((t) => t !== null && t.tag === "property");
      const enumTag = tags.find((t) => t !== null && t.tag === "enum");
      const typeTags = tags.filter((t) => t !== null && t.tag === "type");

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
            push(scan, closeIdx + 2, buildInterface(name, propertyTags, prose));
            owned.push([scan, closeIdx + 2]);
          } else {
            const decl = `type ${name} = ${tag.typeText};`;
            push(scan, closeIdx + 2, prose ? `/** ${prose.replace(/\n/g, " ")} */\n${decl}` : decl);
            owned.push([scan, closeIdx + 2]);
          }
        }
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
            push(close, close + 1, ` as ${typeTags[0].typeText})`);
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
              push(insertAt, insertAt, `: ${typeTags[0].typeText}`);
              push(scan, after, "");
              owned.push([scan, after]);
            }
          }
        }
      }
    }
    scan = closeIdx + 2;
  }

  /** @param {number} startPos @returns {boolean} */
  const isInOwned = (startPos) => owned.some(([from, to]) => startPos >= from && startPos < to);

  /** @param {string} spec @returns {ClassifiedSpec} */
  const classifySpec = (spec) => {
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
      /** @param {import("ts-morph").Node} init @returns {string} */
      const buildHoisted = (init) => {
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
            const fnName = /** @type {import("ts-morph").FunctionExpression} */ (init).getName();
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

  /** @param {import("ts-morph").JSDoc} doc @returns {DocNodeInfo} */
  const normalizeDoc = (doc) => ({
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

  /**
   * @param {import("ts-morph").VariableStatement | import("ts-morph").PropertyAssignment} node
   * @returns {DocCommentInfo | null}
   */
  const docFromComment = (node) => {
    const ranges = node.getLeadingCommentRanges();
    const jsdocRange = [...ranges].reverse().find((r) => r.getText().startsWith("/**"));
    if (!jsdocRange) return null;
    const commentText = jsdocRange.getText();
    const body = commentText.slice(3, -2);
    const { tags } = splitTags(body);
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

  /**
   * @typedef {import("ts-morph").FunctionDeclaration | import("ts-morph").MethodDeclaration | import("ts-morph").ArrowFunction | import("ts-morph").FunctionExpression} FunctionNode
   */

  /** @param {FunctionNode} fnNode @returns {DocInfo[]} */
  const docSource = (fnNode) => {
    if (fnNode.getJsDocs && fnNode.getJsDocs().length > 0)
      return fnNode.getJsDocs().map(normalizeDoc);
    const parent = fnNode.getParent();
    if (parent && parent.getKind() === SyntaxKind.VariableDeclaration) {
      const owner =
        /** @type {import("ts-morph").Node & { getJsDocs?: () => import("ts-morph").JSDoc[] }} */ (
          parent.getParent()
        );
      if (owner.getJsDocs && owner.getJsDocs().length > 0)
        return owner.getJsDocs().map(normalizeDoc);
      const ownerComment =
        owner.getKind() === SyntaxKind.VariableStatement
          ? docFromComment(/** @type {import("ts-morph").VariableStatement} */ (owner))
          : null;
      if (ownerComment) return [ownerComment];
    }
    if (parent && parent.getKind() === SyntaxKind.PropertyAssignment) {
      const fromComment = docFromComment(
        /** @type {import("ts-morph").PropertyAssignment} */ (parent),
      );
      if (fromComment) return [fromComment];
    }
    return [];
  };

  /** @param {FunctionNode} fnNode */
  const processFunction = (fnNode) => {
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
    const parsed = doc.synthetic
      ? doc.parsed
      : /** @type {ParsedTag[]} */ (
          doc.tags.map((tag) => parseTag(normalizeTagNodeText({ getText: () => tag.text })))
        );
    const paramTags = parsed.filter((t) => t !== null && t.tag === "param");
    const returnsTag = parsed.find(
      (t) => t !== null && (t.tag === "returns" || t.tag === "return"),
    );
    const templateTags = parsed.filter((t) => t !== null && t.tag === "template");
    if (paramTags.length === 0 && !returnsTag && templateTags.length === 0) return;

    /** @type {Map<string, ParsedTag>} */
    const direct = new Map();
    /** @type {Map<string, { path: string, typeText: string | null, optional: boolean, desc: string }[]>} */
    const sub = new Map();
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
        const members = subTags.map(
          (t) => `${t.path}${t.optional ? "?" : ""}: ${t.typeText ?? "unknown"}`,
        );
        annotation = `{ ${members.join(", ")} }`;
      } else if (tag && tag.typeText) {
        annotation = tag.typeText;
      }
      if (annotation) {
        const optional = tag && tag.optional && !param.getInitializer();
        push(nameNode.getEnd(), nameNode.getEnd(), `${optional ? "?" : ""}: ${annotation}`);
      } else if (subTags && subTags.length > 0) {
        flags.push({ kind: "subtags-without-type", detail: name });
      }
    }

    if (returnsTag && returnsTag.typeText) {
      const searchFrom = lastParamEnd ?? fnNode.getStart();
      const closeParen = matchParen(sourceText, searchFrom);
      if (closeParen === -1)
        flags.push({ kind: "return-unbalanced", detail: fnNode.getText().slice(0, 40) });
      else push(closeParen + 1, closeParen + 1, `: ${returnsTag.typeText}`);
    }

    if (templateTags.length > 0) {
      const nameNode = "getNameNode" in fnNode ? fnNode.getNameNode() : undefined;
      if (!nameNode || fnNode.getKind() === SyntaxKind.ArrowFunction) {
        flags.push({ kind: "template-on-arrow", detail: fnNode.getText().slice(0, 40) });
      } else {
        const params = templateTags
          .map((t) => {
            const name = t.typeText && t.name ? t.name : t.name;
            if (t.typeText && t.name) return `${name} extends ${t.typeText}`;
            return name;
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
        const lineStartOf = /** @param {number} pos */ (pos) =>
          stripTagLine(sourceText, pos, pos, docStart + 3).start;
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
      processFunction(/** @type {FunctionNode} */ (node));
    } else if (kind === SyntaxKind.ArrowFunction || kind === SyntaxKind.FunctionExpression) {
      const parent = node.getParent();
      if (
        parent &&
        (parent.getKind() === SyntaxKind.VariableDeclaration ||
          parent.getKind() === SyntaxKind.PropertyAssignment)
      ) {
        processFunction(/** @type {FunctionNode} */ (node));
      }
    }
  });

  convertExports();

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
 * @param {TransformOptions} options
 * @returns {{ newText: string, flags: Flag[] }}
 */
export function transformFile({ filePath, sourceText, resolveSpec }) {
  const { newText: out, flags } = transformSyntaxCore({
    filePath,
    sourceText,
    resolveSpec,
    formatInternalSpec: mtsInternalSpec,
  });

  const typeRoots = nodeTypeRoots();
  const check = new Project({
    compilerOptions: {
      allowJs: false,
      noImplicitAny: true,
      strict: true,
      types: ["node"],
      typeRoots,
    },
  });
  const checkFile = check.createSourceFile(filePath.replace(/\.js$/, ".mts"), out, {
    overwrite: true,
  });
  for (const diag of checkFile.getPreEmitDiagnostics()) {
    const code = diag.getCode();
    if (RESIDUAL_CODES.has(code)) {
      flags.push({
        kind: "residual-typing",
        detail: `TS${code} ${diag.getMessageText().toString().slice(0, 90)}`,
      });
    }
  }

  return { newText: out, flags };
}
