import type {
  CompileProgramOptions,
  CompileResult,
  ComponentIR,
} from "./ir.js";
import { flattenProgram } from "./flatten.js";
import { optimizeProgram } from "./optimize.js";
import { emitProgram } from "./emit.js";

/**
 * Whole-program Levia compiler pipeline:
 *   ComponentIR[] -> flattenProgram -> optimizeProgram -> emitProgram
 */
export function compileProgram(
  components: ComponentIR[],
  entryName?: string,
  options?: CompileProgramOptions,
): CompileResult {
  const flattened = flattenProgram(components, entryName, options?.contexts);
  const optimized = optimizeProgram(flattened);
  const result = emitProgram(optimized, options);
  return {
    ...result,
    components: components.map((c) => c.name),
  };
}
