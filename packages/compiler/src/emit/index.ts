import { parseJsStmts } from "../ast-builder.js";
import type { CompileProgramOptions, CompileResult } from "../ir.js";
import {
  createGenericBackend,
  type BackendEmitContext,
  type CompilerBackend,
} from "../backend.js";
import { CodeEmitter } from "../emitter.js";
import type {
  OptimizedProgram,
  SystemSegment,
  TableSpec,
} from "../plan.js";
import type { EmitContext } from "./types.js";
import { planHostTemplates } from "./templates.js";
import { emitTablesAndWriters } from "./tables.js";
import { emitStagingCommit } from "./staging-commit.js";
import { emitRowMutations } from "./row-mutations.js";
import { emitOperators } from "./operators.js";
import { emitSinksAndLifecycle } from "./sinks-and-lifecycle.js";
import { emitMountAndExports } from "./mount.js";

export function emitProgram(
  optimized: OptimizedProgram,
  options?: CompileProgramOptions,
): CompileResult {
  const { tables, segments, tableMaskWordCounts, segHasDynamicHostProps } =
    optimized;

  const backend: CompilerBackend = options?.backend ?? createGenericBackend();
  const hmr = Boolean(options?.hmr);
  const useTemplateFeature =
    !hmr &&
    Boolean(
      backend.supportsTemplates &&
        backend.emitTemplateDecl &&
        backend.emitInstantiateTemplate &&
        backend.emitInsertHost,
    );

  const tableHasRowSel = (t: TableSpec): boolean =>
    t.isLoop && (tableMaskWordCounts.get(t.index)?.totalWords ?? 0) > 0;
  const segHasSinkSel = (seg: SystemSegment): boolean =>
    tables[seg.tableIdx].isLoop && Boolean(segHasDynamicHostProps.get(seg.index));

  const templatePlan = planHostTemplates(
    optimized,
    backend,
    useTemplateFeature,
  );

  const emitter = new CodeEmitter();
  const backendCtx: BackendEmitContext = {
    addImport: (spec, ...names) => emitter.addImport(spec, ...names),
    addModuleInit: (stmt) => emitter.addModuleInit(stmt),
  };
  emitter.addRuntimeImport(
    "createTable",
    "defineOperator",
    "registerCompact",
    "registerFinalizer",
    "registerRowMutations",
    "registerSink",
    "registerStagingCommit",
    "registerRootUnmount",
    "scheduleFlush",
  );
  if (tables.some((t) => t.lists.size > 0)) {
    emitter.addRuntimeImport("createList");
  }
  if (tables.some(tableHasRowSel) || segments.some(segHasSinkSel)) {
    emitter.addRuntimeImport("createRowSelection");
  }
  if (hmr) {
    emitter.addRuntimeImport(
      "getActiveMountRemount",
      "isHmrPreservingHosts",
      "hmrClearHostProp",
      "hmrPlaceReusedHost",
    );
  }
  if (options?.extraRuntimeImports) {
    for (const extra of options.extraRuntimeImports) {
      emitter.addRuntimeImport(extra);
    }
  }
  emitter.setPrelude(options?.prelude);

  const ctx: EmitContext = {
    optimized,
    backend,
    backendCtx,
    emitter,
    useTemplateFeature,
    templatePlan,
    tableHasRowSel,
    segHasSinkSel,
    disposeNames: [],
    hmr,
  };

  // 0. Emit backend template declarations
  if (templatePlan.hostTemplatesByRootKey.size > 0) {
    for (const tmpl of templatePlan.hostTemplatesByRootKey.values()) {
      emitter.stmts(
        parseJsStmts(backend.emitTemplateDecl!(backendCtx, tmpl).join("\n")),
      );
    }
  }

  // 1. Columnar Tables, L1 Bitmasks & External Staging Writers
  emitTablesAndWriters(ctx);

  // 2. Stage 1: registerStagingCommit
  emitStagingCommit(ctx);

  // 3. Stage 2: registerRowMutations
  emitRowMutations(ctx);

  // 4. Stage 3: defineOperator
  emitOperators(ctx);

  // 5. Stage 4a/4b/4c: registerSink, registerFinalizer, registerCompact
  emitSinksAndLifecycle(ctx);

  // 6. Mount, Unmount & Dispose
  emitMountAndExports(ctx);

  const { code, map } = emitter.toResult({
    sourceMapSource: options?.sourceMapSource,
    sourceMapContent: options?.sourceMapContent,
    sourceMapSources: options?.sourceMapSources,
  });
  return { code, map };
}
