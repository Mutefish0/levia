import type {
  CompileProgramOptions,
  CompileResult,
  ComponentIR,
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
    { debugLocals: Boolean(options?.debugLocals) },
  );
  const optimized = optimizeProgram(flattened);
  const result = emitProgram(optimized, options);
  return {
    ...result,
    components: components.map((c) => c.name),
  };
}
