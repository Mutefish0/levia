import type {
  CompileProgramOptions,
  CompileResult,
  ComponentIR,
  TableManifestEntry,
} from "./ir.js";
import { partitionProgram } from "./partition.js";
import { flattenProgram } from "./flatten/index.js";
import { optimizeProgram } from "./optimize.js";
import { emitProgram } from "./emit/index.js";

/**
 * Whole-program Levia compiler pipeline:
 *   ComponentIR[] -> partitionProgram (Fiber-tree heuristic) -> flattenProgram -> optimizeProgram -> emitProgram
 */
export function compileProgram(
  components: ComponentIR[],
  entryName?: string,
  options?: CompileProgramOptions,
): CompileResult {
  const partitioned = partitionProgram(
    components,
    entryName,
    options?.partitionHeuristic,
  );
  const flattened = flattenProgram(
    partitioned.components,
    entryName,
    options?.contexts,
    {
      debugLocals: Boolean(options?.debugLocals),
      hmr: Boolean(options?.hmr),
    },
  );
  const optimized = optimizeProgram(flattened, {
    hmr: Boolean(options?.hmr),
  });
  const result = emitProgram(optimized, options);

  const tableManifest: TableManifestEntry[] = optimized.tables.map((t) => ({
    stableTableKey: t.stableKey,
    tableVar: t.archVar,
    ...(t.parentTableIdx !== undefined
      ? { parentTableKey: optimized.tables[t.parentTableIdx].stableKey }
      : {}),
    isLoop: t.isLoop,
    ownerComponent: t.ownerComponent,
    ...(t.sourceFile ? { sourceFile: t.sourceFile } : {}),
    components: t.components,
    stateCols: t.stableStateCols,
    listCols: t.stableListCols,
  }));

  const componentToTables: Record<string, string[]> = {};
  for (const entry of tableManifest) {
    const seenKeys = new Set<string>();
    for (const c of entry.components) {
      const compKey = c.sourceFile ? `${c.sourceFile}::${c.name}` : c.name;
      if (seenKeys.has(compKey)) continue;
      seenKeys.add(compKey);
      let list = componentToTables[compKey];
      if (!list) {
        list = [];
        componentToTables[compKey] = list;
      }
      list.push(entry.stableTableKey);
    }
  }

  return {
    ...result,
    components: components.map((c) => c.name),
    tableManifest,
    componentToTables,
  };
}
