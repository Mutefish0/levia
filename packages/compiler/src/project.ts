import ts from "typescript";
import type { CompilerBackend } from "./backend.js";
import type {
  CompileResult,
  ComponentIR,
  ContextDeclIR,
  ParsedModule,
  ProjectLoader,
} from "./ir.js";
import type {
  PartitionHeuristic,
  PartitionHeuristicOptions,
} from "./partition.js";
import { parseModule } from "./parse.js";
import { compileProgram } from "./program.js";

function transpilePrelude(statements: readonly string[]): string {
  if (statements.length === 0) return "";
  return ts
    .transpileModule(statements.join("\n"), {
      compilerOptions: {
        target: ts.ScriptTarget.ESNext,
        module: ts.ModuleKind.ESNext,
        verbatimModuleSyntax: true,
      },
    })
    .outputText.trim();
}

function resolveVirtualPath(fromFile: string, specifier: string): string {
  const fromParts = fromFile.split("/").slice(0, -1);
  for (const part of specifier.split("/")) {
    if (part === "." || part === "") continue;
    if (part === "..") fromParts.pop();
    else fromParts.push(part);
  }
  return fromParts.join("/");
}

function findVirtualFile(
  files: Record<string, string>,
  fromFile: string,
  specifier: string,
): string | null {
  const base = resolveVirtualPath(fromFile, specifier);
  const candidates = [
    base,
    `${base}.tsx`,
    `${base}.ts`,
    `${base}/index.tsx`,
    `${base}/index.ts`,
  ];
  for (const c of candidates) {
    if (Object.prototype.hasOwnProperty.call(files, c)) return c;
  }
  return null;
}

/**
 * Compile a multi-file Levia project starting from `entryFile`, using a pluggable
 * loader and optional per-file `ParsedModule` cache (designed for `@levia/vite-plugin`).
 */
export function compileProjectFromLoader(
  entryFile: string,
  loader: ProjectLoader,
): CompileResult {
  const visited = new Set<string>();
  const dependencies: string[] = [];
  const allComponents: ComponentIR[] = [];
  const allContexts: ContextDeclIR[] = [];
  const allModuleStatements: string[] = [];
  const extraRuntimeImports = new Set<string>();
  let entryDefaultCompName = loader.entryComponentName;

  function loadParsed(filePath: string): ParsedModule {
    const cached = loader.moduleCache?.get(filePath);
    if (cached) return cached;
    const source = loader.readFile(filePath);
    const parsed = parseModule(source, filePath);
    loader.moduleCache?.set(filePath, parsed);
    return parsed;
  }

  const inlineNonComponentFiles = loader.inlineNonComponentFiles ?? true;
  let entrySource: string | undefined;
  const sourceMapSources: Record<string, string> = {};

  function visitFile(filePath: string): void {
    if (visited.has(filePath)) return;
    visited.add(filePath);
    dependencies.push(filePath);

    const parsed = loadParsed(filePath);
    if (parsed.source !== undefined) {
      sourceMapSources[filePath] = parsed.source;
    }
    if (filePath === entryFile) {
      entrySource = parsed.source;
    }
    const keptRelativeImports: string[] = [];

    for (const rel of parsed.relativeImportStatements) {
      const resolved = loader.resolveImport(filePath, rel.spec);
      if (!resolved) {
        if (!inlineNonComponentFiles) {
          keptRelativeImports.push(rel.code);
          continue;
        }
        throw new Error(
          `[Levia] Cannot resolve relative import "${rel.spec}" from "${filePath}".`,
        );
      }
      if (!inlineNonComponentFiles) {
        const targetParsed = loadParsed(resolved);
        if (
          targetParsed.components.length === 0 &&
          (targetParsed.contexts?.length ?? 0) === 0
        ) {
          const rewritten =
            filePath === entryFile
              ? rel.code
              : rel.code.slice(0, rel.sourceStart) +
                JSON.stringify(resolved) +
                rel.code.slice(rel.sourceEnd);
          keptRelativeImports.push(rewritten);
          continue;
        }
      }
      visitFile(resolved);
    }

    if (
      filePath === entryFile &&
      !entryDefaultCompName &&
      parsed.components.length > 0
    ) {
      entryDefaultCompName = parsed.components[parsed.components.length - 1].name;
    }

    for (const stmtCode of keptRelativeImports) {
      allModuleStatements.push(stmtCode);
    }
    for (const stmtCode of parsed.moduleStatements) {
      allModuleStatements.push(stmtCode);
    }
    for (const extra of parsed.extraRuntimeImports) {
      extraRuntimeImports.add(extra);
    }
    for (const c of parsed.components) {
      allComponents.push(c);
    }
    for (const ctx of parsed.contexts ?? []) {
      allContexts.push(ctx);
    }
  }

  visitFile(entryFile);

  if (allComponents.length === 0) {
    throw new Error(
      `[Levia] No Levia components found in project entry "${entryFile}".`,
    );
  }

  const prelude = transpilePrelude(allModuleStatements);
  const result = compileProgram(allComponents, entryDefaultCompName, {
    partitionHeuristic: loader.partitionHeuristic,
    backend: loader.backend,
    extraRuntimeImports,
    prelude,
    contexts: allContexts,
    sourceMapSource: entryFile,
    sourceMapContent: entrySource,
    sourceMapSources,
    debugLocals: loader.debugLocals,
    hmr: loader.hmr,
  });

  return {
    ...result,
    dependencies,
  };
}

/**
 * Compile an in-memory multi-file Levia project (`Record<filePath, source>`).
 */
export function compileProject(
  files: Record<string, string>,
  entryFile: string,
  entryComponentName?: string,
): CompileResult {
  if (!Object.prototype.hasOwnProperty.call(files, entryFile)) {
    throw new Error(
      `[Levia] Entry file "${entryFile}" not found in project files.`,
    );
  }

  return compileProjectFromLoader(entryFile, {
    entryComponentName,
    readFile(filePath) {
      return files[filePath];
    },
    resolveImport(fromFile, specifier) {
      return findVirtualFile(files, fromFile, specifier);
    },
  });
}

/**
 * Compile a single Levia TSX module into ESM output.
 */
export function compile(
  source: string,
  filename = "component.tsx",
  options?: {
    backend?: CompilerBackend;
    partitionHeuristic?: PartitionHeuristic | PartitionHeuristicOptions | false;
    debugLocals?: boolean;
    hmr?: boolean;
  },
): CompileResult {
  const parsed = parseModule(source, filename);
  if (parsed.components.length === 0) {
    throw new Error(`[Levia] No Levia components found in "${filename}".`);
  }

  const allModuleStmts = [
    ...parsed.relativeImportStatements.map((r) => r.code),
    ...parsed.moduleStatements,
  ];
  const prelude = transpilePrelude(allModuleStmts);

  return compileProgram(parsed.components, undefined, {
    partitionHeuristic: options?.partitionHeuristic,
    backend: options?.backend,
    debugLocals: options?.debugLocals,
    hmr: options?.hmr,
    extraRuntimeImports: parsed.extraRuntimeImports,
    prelude,
    contexts: parsed.contexts,
    sourceMapSource: filename,
    sourceMapContent: source,
  });
}
