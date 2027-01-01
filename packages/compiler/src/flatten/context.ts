import type { AtomicType } from "levia-js";
import { parseSnippetWithOxc } from "../ast.js";
import { parseJsStmts, type AstNode } from "../ast-builder.js";
import type {
  ComponentIR,
  ContextDeclIR,
  ForLoopIR,
  HostGuardIR,
  ListDeclIR,
} from "../ir.js";
import type { buildCallGraph } from "../call-graph.js";
import type {
  ColumnRef,
  PropBinding,
  RecordRef,
  SystemSegment,
  TableSpec,
} from "../plan.js";

export interface SetterInitHook {
  table: TableSpec;
  colName: string;
  bucket: AstNode[];
  insertAt: number;
}

export interface RecordInitHook {
  table: TableSpec;
  recColName: string;
  fields: Array<{ fieldName: string; colName: string; type: AtomicType }>;
  bucket: AstNode[];
  insertAt: number;
}

export interface RecordSetterInitHook {
  table: TableSpec;
  recColName: string;
  bucket: AstNode[];
  insertAt: number;
}

export interface CreateTableOptions {
  name: string;
  stableKey: string;
  ownerComponent: string;
  sourceFile?: string;
  isLoop: boolean;
  parentTableIdx?: number;
  listColName?: string;
  listOwnerTableIdx?: number;
  loopGuard?: HostGuardIR;
  parentHostCol?: string;
  itemFields?: Array<{ name: string; type: AtomicType }>;
  hasListIndex?: boolean;
}

export interface InstanceScope {
  table: TableSpec;
  prefix: string;
  propsParam?: string;
  propsDestructured?: Record<string, string>;
  propBindings: Map<string, PropBinding>;
  /** useContext whole-object bindings: varName -> (fieldName -> PropBinding) */
  contextVars?: Map<string, Map<string, PropBinding>>;
  /** useContext 1-level destructured bindings: localName -> PropBinding */
  destructuredContexts?: Map<string, PropBinding>;
  /** Local reactive name -> ColumnRef (atomic or memo on this table) */
  localReactive: Map<string, ColumnRef>;
  /** Local 1-level record state name -> RecordRef */
  localRecords: Map<string, RecordRef>;
  /** Local state setter name -> local atomic state name */
  localSetters: Map<string, string>;
  /** Local record state setter name -> local record state name */
  localRecordSetters: Map<string, string>;
  /** Local list name -> colName & owner table */
  localLists: Map<string, { tableIdx: number; colName: string; decl: ListDeclIR }>;
  /** Local resource handle name -> colName & owner table (read-only ref col) */
  localResources: Map<string, { tableIdx: number; colName: string }>;
  /** Local plain JS variable names -> colName & owner table */
  localStatics: Map<string, { tableIdx: number; colName: string; mutable: boolean }>;
  /** Optional loop item binding if directly inside a <For> */
  loopItem?: {
    itemName: string;
    indexName?: string;
    fields: Map<string, AtomicType>;
  };
  guard?: HostGuardIR;
}

export interface PendingLoopExpansion {
  loop: ForLoopIR;
  childTable: TableSpec;
  parentScope: InstanceScope;
  parentCallGraph: ReturnType<typeof buildCallGraph>;
  parentReactiveNames: ReadonlySet<string>;
  parentListNames: ReadonlySet<string>;
  ancestors: Set<string>;
}

export interface FlattenContext {
  compMap: Map<string, ComponentIR>;
  contextDeclMap: Map<string, ContextDeclIR>;
  tables: TableSpec[];
  segments: SystemSegment[];
  setterInitHooks: SetterInitHook[];
  recordInitHooks: RecordInitHook[];
  recordSetterInitHooks: RecordSetterInitHook[];
  debugLocals: boolean;
  hmr: boolean;
  nextUid: () => number;
  createTable: (opts: CreateTableOptions) => TableSpec;
  createSegment: (table: TableSpec, suffix?: string) => SystemSegment;
}

export function createFlattenContext(
  components: ComponentIR[],
  contextDecls: readonly ContextDeclIR[],
  opts?: { debugLocals?: boolean; hmr?: boolean },
): FlattenContext {
  const compMap = new Map<string, ComponentIR>();
  for (const c of components) compMap.set(c.name, c);

  const contextDeclMap = new Map<string, ContextDeclIR>();
  for (const ctx of contextDecls) contextDeclMap.set(ctx.name, ctx);

  const tables: TableSpec[] = [];
  const segments: SystemSegment[] = [];
  let uidCounter = 0;

  function createTable(opts: CreateTableOptions): TableSpec {
    const idx = tables.length;
    const t: TableSpec = {
      index: idx,
      name: opts.name,
      archVar: `${opts.name}_Table`,
      stableKey: opts.stableKey,
      ownerComponent: opts.ownerComponent,
      ...(opts.sourceFile ? { sourceFile: opts.sourceFile } : {}),
      components: [],
      stableStateCols: [],
      stableListCols: [],
      hmrStateBindings: [],
      hmrListBindings: [],
      hmrEffectBindings: [],
      isLoop: opts.isLoop,
      parentTableIdx: opts.parentTableIdx,
      listColName: opts.listColName,
      listOwnerTableIdx: opts.listOwnerTableIdx,
      loopGuard: opts.loopGuard,
      parentHostCol: opts.parentHostCol,
      itemFields: opts.itemFields,
      ...(opts.hasListIndex ? { hasListIndex: true } : {}),
      atomics: new Map(),
      records: new Map(),
      escapedRecords: new Set(),
      memos: new Map(),
      lists: new Map(),
      subscribed: new Set(),
      branches: [],
      hosts: [],
      resources: [],
      staticCols: new Set(),
      ancestorIdCols: new Set(),
      segmentIndices: [],
    };
    tables.push(t);
    return t;
  }

  function createSegment(table: TableSpec, suffix?: string): SystemSegment {
    const idx = segments.length;
    const seg: SystemSegment = {
      index: idx,
      tableIdx: table.index,
      name: suffix
        ? `${table.name}_${suffix}`
        : `${table.name}_seg${table.segmentIndices.length}`,
      initStmts: [],
      hookSteps: [],
      branchIds: [],
      branchInitStmts: new Map(),
      initializedLists: new Set(),
      hosts: [],
      resources: [],
    };
    segments.push(seg);
    table.segmentIndices.push(idx);
    return seg;
  }

  return {
    compMap,
    contextDeclMap,
    tables,
    segments,
    setterInitHooks: [],
    recordInitHooks: [],
    recordSetterInitHooks: [],
    debugLocals: Boolean(opts?.debugLocals),
    hmr: Boolean(opts?.hmr),
    nextUid: () => uidCounter++,
    createTable,
    createSegment,
  };
}

export function getInitBucket(
  seg: SystemSegment,
  guard: HostGuardIR | undefined,
): AstNode[] {
  if (!guard) return seg.initStmts;
  let bucket = seg.branchInitStmts.get(guard.branchId);
  if (!bucket) {
    bucket = { then: [], else: [] };
    seg.branchInitStmts.set(guard.branchId, bucket);
  }
  return guard.state === 1 ? bucket.then : bucket.else;
}

export function addInitStmt(
  seg: SystemSegment,
  guard: HostGuardIR | undefined,
  ...stmts: AstNode[]
): void {
  getInitBucket(seg, guard).push(...stmts);
}

export function addInitLine(
  seg: SystemSegment,
  guard: HostGuardIR | undefined,
  line: string,
): void {
  getInitBucket(seg, guard).push(...parseJsStmts(line));
}

export function checkNoTopLevelListCalls(
  stmtCode: string,
  listNames: ReadonlySet<string>,
): void {
  if (listNames.size === 0) return;
  const { ast } = parseSnippetWithOxc(stmtCode, "body");
  function visit(node: any, fnDepth: number): void {
    if (!node || typeof node !== "object") return;
    const isFn =
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression";
    const nextDepth = isFn ? fnDepth + 1 : fnDepth;
    if (
      fnDepth === 0 &&
      node.type === "CallExpression" &&
      node.callee?.type === "MemberExpression" &&
      !node.callee.computed &&
      node.callee.object?.type === "Identifier" &&
      node.callee.property?.type === "Identifier" &&
      listNames.has(node.callee.object.name) &&
      (node.callee.property.name === "add" ||
        node.callee.property.name === "remove" ||
        node.callee.property.name === "swap" ||
        node.callee.property.name === "clear")
    ) {
      throw new Error(
        `[Levia] Cannot call "${node.callee.object.name}.${node.callee.property.name}()" in component initialization. Move list commands into an event, async, or effect callback.`,
      );
    }
    for (const [k, v] of Object.entries(node)) {
      if (k === "type" || k === "start" || k === "end" || k === "loc") continue;
      if (Array.isArray(v)) {
        for (const item of v) visit(item, nextDepth);
      } else if (v && typeof v === "object") {
        visit(v, nextDepth);
      }
    }
  }
  visit(ast, 0);
}
