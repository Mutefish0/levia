import type { SourceLoc } from "../ast-builder.js";
import type {
  BackendEmitContext,
  CompilerBackend,
} from "../backend.js";
import type { CodeEmitter } from "../emitter.js";
import type {
  FlattenedHost,
  FlattenedHostProp,
  OptimizedProgram,
  SystemSegment,
  TableSpec,
} from "../plan.js";

export interface BlueprintNodeJson {
  tag: string;
  props?: Array<[string, string | boolean]>;
  children?: BlueprintNodeJson[];
  slot?: number;
}

export interface TemplateNodeSpec {
  host: FlattenedHost;
  /** Slot index in reusable slots array (-1 if node needs neither ref col nor runtime props) */
  slot: number;
  /** Runtime props NOT baked into the blueprint */
  runtimeProps: FlattenedHostProp[];
  /** Whether this host needs a table ref column */
  needsCol: boolean;
}

export interface HostTemplateSpec {
  varName: string;
  slotsVar: string;
  slotCount: number;
  slotPropNames: string[][];
  tableIdx: number;
  root: FlattenedHost;
  isRoot?: boolean;
  blueprint: BlueprintNodeJson;
  nodes: TemplateNodeSpec[];
}

export interface HostTemplatePlan {
  hostTemplatesByRootKey: Map<string, HostTemplateSpec>;
  hostTemplateMemberToRootKey: Map<string, string>;
  tableRequiredHostCols: Map<number, Set<string>>;
  tableClearContainerMeta: Map<
    number,
    { parentTableIdx: number; parentHostCol: string; rootHostCols: string[] }
  >;
  hostHasTableCol: (tableIdx: number, colName: string) => boolean;
}

export interface EmitContext {
  optimized: OptimizedProgram;
  backend: CompilerBackend;
  backendCtx: BackendEmitContext;
  emitter: CodeEmitter;
  lines: string[];
  pushLine: (text: string, loc?: SourceLoc) => void;
  pushLines: (items: readonly string[], loc?: SourceLoc) => void;
  useTemplateFeature: boolean;
  templatePlan: HostTemplatePlan;
  tableHasRowSel: (t: TableSpec) => boolean;
  segHasSinkSel: (seg: SystemSegment) => boolean;
  disposeNames: string[];
}
