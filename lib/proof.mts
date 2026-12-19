import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { includeMatcher, relPath, toComparePath } from "./paths.mts";
import { configEditsFor, applyTextEdits } from "./jsonc.mts";
import { addFlag } from "./flag-kinds.mts";
import type { TsModeTarget, TsDiag } from "./ts-mode.mts";

export function formatDiagnostic(diag: ts.Diagnostic, root: string): string {
  if (diag.file) {
    const pos = diag.file.getLineAndCharacterOfPosition(diag.start ?? 0);
    return `${relPath(root, diag.file.fileName)}:${pos.line + 1}:${pos.character + 1} TS${diag.code} ${ts.flattenDiagnosticMessageText(diag.messageText, " ")}`;
  }
  return `tsconfig.json TS${diag.code} ${ts.flattenDiagnosticMessageText(diag.messageText, " ")}`;
}

function collectErrors(program: ts.Program, root: string): TsDiag[] {
  const out: TsDiag[] = [];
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

function compileBaseline(root: string, parsed: ts.ParsedCommandLine): TsDiag[] {
  const options = { ...parsed.options, noEmit: true, noCheck: false };
  const program = ts.createProgram({ rootNames: parsed.fileNames, options });
  return collectErrors(program, root);
}

/**
 * One compiler per --ts run. The retry loop asks for many nearly identical
 * programs, so the host is built once, source files are cached by path
 * (overlay text per path never changes within a run), and each program is
 * created with the previous one as `oldProgram` for incremental reuse.
 */
function makeProofCompiler(root: string): {
  compile: (
    editedText: string,
    overlay: Map<string, string>,
    removed: Set<string>,
  ) => { fileNames: string[]; diags: TsDiag[] };
} {
  const configPath = path.join(root, "tsconfig.json");
  const errors: string[] = [];
  const state = {
    editedText: "",
    overlay: new Map<string, string>(),
    removed: new Set<string>(),
  };
  const sourceFileCache = new Map<string, ts.SourceFile>();
  let lastProgram: ts.Program | null = null;
  let host: ts.CompilerHost | null = null;
  let options: ts.CompilerOptions | null = null;

  const configHost: ts.ParseConfigFileHost = {
    useCaseSensitiveFileNames: true,
    readDirectory: (dir, extensions, excludes, includes, depth) => {
      const real = ts.sys.readDirectory(dir, extensions, excludes, includes, depth);
      const kept = real.filter(
        (f) =>
          !state.removed.has(toComparePath(f)) && !state.overlay.has(toComparePath(f)),
      );
      const includeRes = (includes ?? []).map((p) => includeMatcher(p, root));
      const excludeRes = (excludes ?? []).map((p) => includeMatcher(p, root));
      for (const file of state.overlay.keys()) {
        const posixFile = toComparePath(file);
        if (!includeRes.some((re) => re.test(posixFile))) continue;
        if (excludeRes.some((re) => re.test(posixFile))) continue;
        if (extensions && extensions.length > 0 && !extensions.includes(path.extname(file)))
          continue;
        kept.push(file);
      }
      return kept;
    },
    fileExists: (file) =>
      state.overlay.has(file) || (fs.existsSync(file) && fs.statSync(file).isFile()),
    readFile: (file) => {
      if (file === configPath) return state.editedText;
      const text = state.overlay.get(file);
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

  const compile = (
    editedText: string,
    overlay: Map<string, string>,
    removed: Set<string>,
  ): { fileNames: string[]; diags: TsDiag[] } => {
    state.editedText = editedText;
    state.overlay = overlay;
    state.removed = removed;
    errors.length = 0;
    const reparsed = ts.getParsedCommandLineOfConfigFile(configPath, {}, configHost);
    if (!reparsed) return { fileNames: [], diags: errors.map(toTsDiag) };
    if (!host || !options) {
      options = { ...reparsed.options, noEmit: true, noCheck: false };
      const baseHost = ts.createCompilerHost(options, false);
      host = {
        getSourceFile: (fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile) => {
          const text = state.overlay.get(fileName);
          if (text !== undefined) {
            const cached = sourceFileCache.get(fileName);
            if (cached) return cached;
            const sf = ts.createSourceFile(fileName, text, languageVersionOrOptions, true);
            sourceFileCache.set(fileName, sf);
            return sf;
          }
          if (state.removed.has(fileName)) return undefined;
          const cached = sourceFileCache.get(fileName);
          if (cached) return cached;
          const sf = baseHost.getSourceFile(
            fileName,
            languageVersionOrOptions,
            onError,
            shouldCreateNewSourceFile,
          );
          if (sf) sourceFileCache.set(fileName, sf);
          return sf;
        },
        writeFile: () => {},
        fileExists: (file) =>
          state.overlay.has(file) || (fs.existsSync(file) && fs.statSync(file).isFile()),
        readFile: (file) => {
          const text = state.overlay.get(file);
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
        realpath: (p) => (state.overlay.has(p) ? p : baseHost.realpath ? baseHost.realpath(p) : p),
        getCurrentDirectory: () => root,
        useCaseSensitiveFileNames: () => true,
        getCanonicalFileName: (f) => baseHost.getCanonicalFileName(f),
        getDefaultLibFileName: (o) => baseHost.getDefaultLibFileName(o),
        getNewLine: () => baseHost.getNewLine(),
      };
    }
    const program = ts.createProgram({
      rootNames: reparsed.fileNames,
      options,
      host,
      oldProgram: lastProgram ?? undefined,
    });
    lastProgram = program;
    const diags = [...errors.map(toTsDiag), ...collectErrors(program, root)];
    return { fileNames: reparsed.fileNames, diags };
  };

  return { compile };
}

function toTsDiag(message: string): TsDiag {
  return { file: "tsconfig.json", line: 0, col: 0, code: 0, message, key: `config|0|${message}` };
}

function trunc(detail: string): string {
  return detail.length > 90 ? `${detail.slice(0, 87)}...` : detail;
}


/**
 * The project-wide differential proof. Compiles the strict baseline once, then
 * proposes the whole candidate batch at once. A failing batch retries by
 * attribution: errors sitting on candidate files mark their files as suspects,
 * the non-suspects re-prove as one batch, and the suspects settle recursively,
 * so every acceptance still follows a clean compile of exactly the accepted
 * set. `allowFlags` may hold "residual-typing" to waive a candidate's own
 * proof failure.
 */
export function runProof(opts: {
  root: string;
  parsed: ts.ParsedCommandLine;
  configText: string;
  candidates: TsModeTarget[];
  allowFlags: Set<string>;
}): { accepted: TsModeTarget[]; baselineDiagnostics: TsDiag[] } {
  const { root, parsed, configText, candidates, allowFlags } = opts;
  const accepted: TsModeTarget[] = [];
  const expectedKeys = new Set();
  if (candidates.length === 0) return { accepted, baselineDiagnostics: [] };
  const baseline = compileBaseline(root, parsed);
  if (baseline.length === 0) {
    const proof = makeProofCompiler(root);
    const attempt = (batch: TsModeTarget[]): { live: TsModeTarget[]; newErrors: TsDiag[] } => {
      const active = [...accepted, ...batch];
      const edits = active.flatMap((t) =>
        configEditsFor(root, configText, relPath(root, t.file), ".ts"),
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
      const result = proof.compile(editedText, overlay, removed);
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
    const waiveResidual = (t: TsModeTarget, errors: TsDiag[]): boolean => {
      if (!allowFlags.has("residual-typing")) return false;
      for (const e of errors) expectedKeys.add(e.key);
      if (!t.allowedKinds.includes("residual-typing")) t.allowedKinds.push("residual-typing");
      accepted.push(t);
      return true;
    };
    const flagResidual = (t: TsModeTarget, errors: TsDiag[]): void => {
      for (const e of errors)
        addFlag(t, {
          kind: "residual-typing",
          detail: trunc(`${e.file}:${e.line}:${e.col} TS${e.code} ${e.message}`),
        });
      t.status = "flagged";
    };
    const settle = (
      batch: TsModeTarget[],
      result0?: { live: TsModeTarget[]; newErrors: TsDiag[] },
    ): void => {
      const pending = batch.filter((t) => t.status === "ready");
      if (pending.length === 0) return;
      const result = result0 ?? attempt(pending);
      if (result.newErrors.length === 0) {
        accepted.push(...result.live);
        return;
      }
      const errorFiles = new Set(result.newErrors.map((e) => e.file));
      const suspects = pending.filter((t) => errorFiles.has(relPath(root, t.to)));
      if (suspects.length > 0 && suspects.length < pending.length) {
        settle(suspects);
        settle(pending.filter((t) => !suspects.includes(t)));
        return;
      }
      if (pending.length === 1) {
        const t = pending[0];
        if (!waiveResidual(t, result.newErrors)) flagResidual(t, result.newErrors);
        return;
      }
      const mid = Math.floor(pending.length / 2);
      settle(pending.slice(0, mid));
      settle(pending.slice(mid));
    };
    const batchResult = attempt(candidates);
    if (batchResult.newErrors.length === 0) accepted.push(...batchResult.live);
    else if (batchResult.live.length === candidates.length) settle(candidates, batchResult);
    else settle(candidates);
  } else {
    for (const t of candidates) t.status = "blocked";
  }
  return { accepted, baselineDiagnostics: baseline };
}
