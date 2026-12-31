import ts from "typescript";

export { compileProgram } from "./program.js";
export {
  canShareSiblings,
  computeSumCol,
  createDefaultPartitionHeuristic,
  createDevPartitionHeuristic,
  partitionProgram,
} from "./partition.js";
export type {
  FiberNode,
  PartitionAction,
  PartitionHeuristic,
  PartitionHeuristicOptions,
  PartitionPlan,
  PartitionResult,
  PartitionTree,
} from "./partition.js";
export { parseModule, parseTsxToIR, parseTsrxToIR } from "./parse.js";
export {
  compile,
  compileProject,
  compileProjectFromLoader,
} from "./project.js";
export { CodeEmitter } from "./emitter.js";
export { createGenericBackend } from "./backend.js";
export type {
  BackendEmitContext,
  CommitBatchContext,
  CommitBatchPlan,
  CompilerBackend,
  HostCreateRequest,
  HostSetPropRequest,
  HostTemplateBlueprint,
} from "./backend.js";
export type {
  AtomicDeclIR,
  ChildComponentIR,
  CompileProgramOptions,
  CompileResult,
  ComponentIR,
  EffectDeclIR,
  ForLoopIR,
  HostNodeIR,
  HostPropBindingIR,
  IfBranchIR,
  ListDeclIR,
  MemoDeclIR,
  ParsedModule,
  ProjectLoader,
  ResourceDeclIR,
  TableManifestComponentEntry,
  TableManifestEntry,
} from "./ir.js";

export function checkCompiler(): string {
  return `Levia compiler ready (TS ${ts.version})`;
}
