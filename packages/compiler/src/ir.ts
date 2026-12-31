import type { AtomicType } from "levia-js";
import type { AstNode, SourceLoc } from "./ast-builder.js";
import type { CompilerBackend } from "./backend.js";
import type {
  PartitionHeuristic,
  PartitionHeuristicOptions,
} from "./partition.js";

export interface RecordFieldIR {
  name: string;
  type: AtomicType;
}

export interface RecordDeclIR {
  name: string;
  setterName?: string;
  fields: RecordFieldIR[];
  initExpr: string;
  initAst?: AstNode;
  loc?: SourceLoc;
}

export interface AtomicDeclIR {
  name: string;
  setterName?: string;
  type: AtomicType;
  initExpr: string;
  initAst?: AstNode;
  loc?: SourceLoc;
}

export type HookStepIR =
  | { kind: "memo"; index: number }
  | { kind: "effect"; index: number };

export interface MemoDeclIR {
  name: string;
  type?: AtomicType;
  /** Present when useMemo<T>() returns a 1-level flat record */
  fields?: RecordFieldIR[];
  expr: string;
  exprAst?: AstNode;
  /** 由编译器语义分析自动收集的依赖 */
  deps: string[];
  loc?: SourceLoc;
}

export interface EffectDeclIR {
  body: string;
  bodyAst?: AstNode;
  deps: string[];
  loc?: SourceLoc;
}

export interface ListFieldIR {
  name: string;
  type: AtomicType;
}

export interface ListDeclIR {
  name: string;
  fields: ListFieldIR[];
  initialItemsExpr?: string;
}

export interface HostPropBindingIR {
  propName: string;
  expr: string;
  exprAst?: AstNode;
  isEvent?: boolean;
  loc?: SourceLoc;
}

export interface HostGuardIR {
  branchId: string;
  state: 1 | 2;
}

export interface IfBranchIR {
  id: string;
  testExpr: string;
  testAst?: AstNode;
  hasAlternate: boolean;
  parentGuard?: HostGuardIR;
}

export interface HostNodeIR {
  id: string;
  /** Intrinsic element tag name, e.g. "div", "span", "host" */
  tag?: string;
  /** Optional parent host id within the same component scope */
  parentHostId?: string;
  props: HostPropBindingIR[];
  guard?: HostGuardIR;
}

export interface ChildPropIR {
  propName: string;
  expr: string;
  isEvent?: boolean;
}

export interface ChildComponentIR {
  id: string;
  componentName: string;
  props: ChildPropIR[];
  guard?: HostGuardIR;
  /** 若该子组件嵌套在宿主元素内，记录父宿主节点 ID */
  parentHostId?: string;
  /** 若该子组件嵌套在 <Ctx.Provider> 内，记录最近一层 Provider ID */
  providerId?: string;
}

export interface ContextDeclIR {
  name: string;
  fields: Record<string, PropTypeInfo>;
}

export interface ContextProviderIR {
  id: string;
  contextName: string;
  props: ChildPropIR[];
  guard?: HostGuardIR;
  parentProviderId?: string;
}

export interface ContextUseIR {
  contextName: string;
  /** 整对象绑定名，如 const theme = useContext(ThemeCtx) */
  varName?: string;
  /** 1 层解构绑定：localName -> fieldName，如 const { color: c, fontSize } = useContext(ThemeCtx) */
  destructured?: Record<string, string>;
}

export type TemplateOrderItemIR =
  | { kind: "host"; index: number }
  | { kind: "child"; index: number }
  | { kind: "if"; index: number }
  | { kind: "for"; index: number };

export interface ResourceDeclIR {
  /** 可选绑定变量名（如 const ctx = useResource(...)） */
  name?: string;
  /** create 回调体形式：单表达式或语句块 */
  createKind: "expr" | "body";
  /** create 回调源码（不含外层 () =>） */
  createCode: string;
  createAst?: AstNode;
  /** dispose 回调可选参数名（如 (res) => ... 中的 res） */
  disposeParam?: string;
  /** dispose 回调源码体 */
  disposeBody: string;
  disposeAst?: AstNode;
}

export type InitStepIR =
  | { kind: "atomic" | "record" | "memo" | "effect" | "list" | "resource"; index: number }
  | { kind: "statement"; code: string; ast?: AstNode; bindings: string[]; mutable?: boolean };

export interface ForLoopIR {
  /** 子表后缀，如 "List0" */
  id: string;
  /** 迭代项变量名，如 "item" */
  itemName: string;
  /** 可选索引变量名 */
  indexName?: string;
  /** 迭代源表达式，如 "particles" */
  iterableExpr: string;
  guard?: HostGuardIR;
  /** 若该 <List> 嵌套在宿主元素内（如 <tbody>），记录父宿主节点 ID */
  parentHostId?: string;
  /** 若该 <List> 嵌套在 <Ctx.Provider> 内，记录最近一层 Provider ID */
  providerId?: string;
  /** Metadata attached when this ForLoopIR was synthesized by partitionProgram */
  partitionMeta?: {
    kind: "extract" | "share";
    componentName: string;
    sourceFile?: string;
    refCount: number;
  };
  atomics: AtomicDeclIR[];
  records?: RecordDeclIR[];
  memos: MemoDeclIR[];
  effects: EffectDeclIR[];
  lists?: ListDeclIR[];
  hosts: HostNodeIR[];
  children?: ChildComponentIR[];
  providers?: ContextProviderIR[];
  branches?: IfBranchIR[];
  loops?: ForLoopIR[];
  templateOrder?: TemplateOrderItemIR[];
  pipeline?: HookStepIR[];
  init?: InitStepIR[];
}

export interface PropTypeInfo {
  name: string;
  kind: "reactive" | "plain";
  scalarType?: AtomicType;
  recordFields?: RecordFieldIR[];
}

export interface ComponentIR {
  name: string;
  /** Original component name before partitionProgram renaming (e.g. "Badge" for "Badge__p0") */
  origName?: string;
  /** Source filename where this component was declared */
  sourceFile?: string;
  loc?: SourceLoc;
  /** Source location of the component's final `return (<...>)` statement */
  returnLoc?: SourceLoc;
  propsParam?: string;
  /** 1 层解构 props 绑定：localName -> propName，如 function Card({ title, count: c }) */
  propsDestructured?: Record<string, string>;
  propTypes?: Record<string, PropTypeInfo>;
  contexts?: ContextUseIR[];
  atomics: AtomicDeclIR[];
  records?: RecordDeclIR[];
  memos: MemoDeclIR[];
  effects: EffectDeclIR[];
  lists?: ListDeclIR[];
  resources?: ResourceDeclIR[];
  hosts: HostNodeIR[];
  children?: ChildComponentIR[];
  providers?: ContextProviderIR[];
  branches?: IfBranchIR[];
  loops?: ForLoopIR[];
  templateOrder?: TemplateOrderItemIR[];
  pipeline?: HookStepIR[];
  init?: InitStepIR[];
}

export interface ParsedModule {
  filename: string;
  source?: string;
  components: ComponentIR[];
  contexts?: ContextDeclIR[];
  moduleStatements: string[];
  relativeImports: string[];
  relativeImportStatements: Array<{
    spec: string;
    code: string;
    sourceStart: number;
    sourceEnd: number;
  }>;
  extraRuntimeImports: string[];
}

export interface CompileProgramOptions {
  /** Pluggable Fiber-tree partitioning heuristic, options, or `false` to disable. */
  partitionHeuristic?: PartitionHeuristic | PartitionHeuristicOptions | false;
  /** Optional pluggable renderer codegen backend (e.g. `dom()` from `@levia/dom/compiler`). Defaults to `createGenericBackend()`. */
  backend?: CompilerBackend;
  /** Additional non-compile-time imports from "levia-js" (e.g. flush, runWithMountScope) */
  extraRuntimeImports?: Iterable<string>;
  /** Transpiled module-level prelude (constants, helpers, non-Levia imports) */
  prelude?: string;
  /** Compile-time context declarations across the whole program */
  contexts?: readonly ContextDeclIR[];
  /** Optional source filename for SourceMap generation */
  sourceMapSource?: string;
  /** Optional original source content for SourceMap `sourcesContent` */
  sourceMapContent?: string;
  /** Optional map of all project source files (filePath -> sourceContent) for multi-file V3 SourceMaps */
  sourceMapSources?: Record<string, string>;
  /** Emit local `const` bindings for reactive reads inside useEffect/useMemo/events for DevTools hover inspection (dev only) */
  debugLocals?: boolean;
  /** Emit dev-mode state-preserving HMR snapshot/restore helpers and `import.meta.hot.accept` */
  hmr?: boolean;
}

export interface ProjectLoader {
  /** Pluggable Fiber-tree partitioning heuristic, options, or `false` to disable. */
  partitionHeuristic?: PartitionHeuristic | PartitionHeuristicOptions | false;
  /** Optional pluggable renderer codegen backend (e.g. `dom()` from `@levia/dom/compiler`). */
  backend?: CompilerBackend;
  /** Emit local `const` bindings for reactive reads for DevTools hover inspection (dev only) */
  debugLocals?: boolean;
  /** Emit dev-mode state-preserving HMR snapshot/restore helpers and `import.meta.hot.accept` */
  hmr?: boolean;
  readFile(filePath: string): string;
  resolveImport(fromFile: string, specifier: string): string | null;
  /** Optional per-file parsed module cache (reused across Vite HMR updates) */
  moduleCache?: Map<string, ParsedModule>;
  entryComponentName?: string;
  /**
   * When false (recommended for bundlers like Vite), relative imports pointing to
   * non-Levia modules (e.g. shared `.ts` utils/stores) are preserved as normal ESM
   * imports instead of being inlined into the compiled output.
   * Defaults to true for virtual-filesystem `compileProject`.
   */
  inlineNonComponentFiles?: boolean;
}

export interface TableManifestComponentEntry {
  name: string;
  sourceFile?: string;
  stablePath: string;
}

export interface TableManifestEntry {
  /** Deterministic tree path, e.g. "App/Section#0/Badge#0" */
  stableTableKey: string;
  /** Generated runtime table variable name, e.g. "App_Part0_Table" */
  tableVar: string;
  /** Parent table's stableTableKey (undefined for root table) */
  parentTableKey?: string;
  /** Whether this table is a <List> or partitioned child table */
  isLoop: boolean;
  /** Original component name that owns this table */
  ownerComponent: string;
  /** Source file path of the owning component */
  sourceFile?: string;
  /** All components (including inlined ones) residing in this table */
  components: TableManifestComponentEntry[];
  /** Reactive state column names (useState scalar + record base names) */
  stateCols: string[];
  /** Dynamic list column names (useList) */
  listCols: string[];
}

export interface CompileResult {
  code: string;
  /** Standard V3 SourceMap generated by esrap when emitting AST */
  map?: any;
  /** Resolved project file paths consumed during project compilation (for Vite addWatchFile) */
  dependencies?: string[];
  /** Component names compiled into this module */
  components?: string[];
  /** Per-table compile-time metadata with stable keys and component origins */
  tableManifest?: TableManifestEntry[];
  /** Reverse index: "sourceFile::ComponentName" (or "ComponentName") -> stableTableKey[] */
  componentToTables?: Record<string, string[]>;
}
