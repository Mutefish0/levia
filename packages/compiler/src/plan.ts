import type { AtomicType } from "levia-js";
import { walk } from "estree-walker";
import { b, type AstNode, type SourceLoc } from "./ast-builder.js";
import type {
  ComponentIR,
  HostGuardIR,
  ListDeclIR,
} from "./ir.js";

// ============================================================================
// Whole-Program Internal IR (shared across flatten -> optimize -> emit)
// ============================================================================

export interface ColumnRef {
  tableIdx: number;
  colName: string;
  type: AtomicType;
  kind: "atomic" | "memo";
}

export interface RecordRef {
  tableIdx: number;
  /** Base record identifier on owner table (without __field suffix) */
  recColName: string;
  fields: Array<{ fieldName: string; colRef: ColumnRef }>;
}

export interface PropBinding {
  kind: "reactive" | "setter" | "listId" | "callback" | "plain" | "frozen";
  /** For reactive or setter prop: points directly to source column */
  colRef?: ColumnRef;
  /** For Reactive<Record> or StateSetter<Record> prop: points to owner table's record columns */
  recordRef?: RecordRef;
  /** Dynamic emitter for cross-table / nested-safe access */
  emitAccess?: (
    fromTableIdx: number,
    rowVar: string,
    idVar: string,
    nested: boolean,
    mode: "system" | "mount",
  ) => string;
  /** For callback / plain / listId fallback */
  parentExpr: string;
  parentMountExpr: string;
  /** Whether callback mutates state or lists (for useResource dispose readonly check) */
  mutatesState?: boolean;
  /**
   * True when a Reactive<T> prop was degraded to a zero-column static/constant binding in prod
   * (zero reactive deps -> zero typed-array column, zero FlattenedHookStep).
   */
  degradedFromReactive?: boolean;
  /** For degraded Reactive<Record> props: per-field static expressions (zero columns) */
  degradedRecordFields?: ReadonlyMap<
    string,
    { sysExpr: string; mountExpr: string; type: AtomicType }
  >;
}

export interface FlattenedBranch {
  id: string;
  tableIdx: number;
  segmentIdx: number;
  testSysExpr: string;
  testSysAst?: AstNode;
  testMountExpr: string;
  testMountAst?: AstNode;
  deps: ColumnRef[];
  hasAlternate: boolean;
  parentGuard?: HostGuardIR;
}

export interface DynamicHostPropMeta {
  hostColName: string;
  propName: string;
  propIdx: number;
  wordIdx: number;
  dirtyColName: string;
  bitMask: number;
  committedColName: string;
  committedColType: AtomicType | "ref";
  isBoolCommitted: boolean;
}

export interface FlattenedHostProp {
  propName: string;
  isEvent: boolean;
  sysCode: string;
  sysAst?: AstNode;
  mountCode: string;
  mountAst?: AstNode;
  deps: ColumnRef[];
  dynamicMeta?: DynamicHostPropMeta;
  loc?: SourceLoc;
}

export interface FlattenedHost {
  colName: string;
  /** Deterministic host key within its owner table, e.g. "div#0", "input#0", "#text#0" */
  stableHostKey?: string;
  tag?: string;
  parentHostCol?: string;
  tableIdx: number;
  segmentIdx: number;
  guard?: HostGuardIR;
  props: FlattenedHostProp[];
  /** Optional anchor host colName in same table for ordered DOM insertion */
  nextSiblingHostCol?: string;
}

export interface FlattenedHookStep {
  kind: "memo" | "effect";
  guard?: HostGuardIR;
  /** For scalar memo */
  colName?: string;
  type?: AtomicType;
  /** For 1-level record memo */
  recordFields?: Array<{
    fieldName: string;
    colName: string;
    type: AtomicType;
    /** Present when memo expression is a direct object literal (zero-alloc path) */
    sysFieldExpr?: string;
    sysFieldAst?: AstNode;
  }>;
  sysCode: string;
  sysAst?: AstNode;
  sysStmts?: AstNode[];
  mountCode: string;
  deps: ColumnRef[];
  usesId: boolean;
  /** Structured metadata collected during AST rewrite (eliminates downstream regex scanning) */
  selfColReads?: ReadonlySet<string>;
  inlineStagedWords?: ReadonlySet<number>;
  usesDirty?: boolean;
  loc?: SourceLoc;
}

export interface FlattenedResource {
  /** Index within table.resources (used for __resAlive bitmask) */
  resIdx: number;
  colName: string;
  guard?: HostGuardIR;
  disposeParam?: string;
  disposeCode: string;
  disposeStmts?: AstNode[];
  disposeUsesId: boolean;
  /** Deterministic key for HMR resource matching, e.g. "res#0" or "Inner#0.res#0" */
  stableResKey?: string;
  /** Normalized create/dispose AST signatures for HMR reuse validation */
  createSig?: string;
  disposeSig?: string;
  /** True when create() mutates reactive state/lists (must recreate on HMR) */
  recreateOnHmr?: boolean;
}

export interface TableSpec {
  index: number;
  name: string;
  archVar: string;
  /** Deterministic tree path key, e.g. "App/Section#0/Badge#0" */
  stableKey: string;
  /** Original component name that owns this table */
  ownerComponent: string;
  /** Source file of the owning component */
  sourceFile?: string;
  /** All components (including inlined ones) residing in this table */
  components: Array<{ name: string; sourceFile?: string; stablePath: string }>;
  /** Stable logical state column names (useState scalar + record base names) */
  stableStateCols: string[];
  /** Stable logical dynamic list column names (excluding synthetic __part_ lists) */
  stableListCols: string[];
  /** Per-column HMR state bindings (logicalKey -> runtime colName, AtomicType & normalized init signature) */
  hmrStateBindings: Array<{
    logicalKey: string;
    colName: string;
    type: AtomicType;
    initSig: string;
  }>;
  /** Per-column HMR list bindings (logicalKey -> runtime list colName & normalized init signature) */
  hmrListBindings: Array<{
    logicalKey: string;
    colName: string;
    initSig: string;
  }>;
  /** Per-effect HMR bindings (logicalKey -> bodySig & dep accessor expressions at row __r) */
  hmrEffectBindings: Array<{
    logicalKey: string;
    bodySig: string;
    depAccessors: string[];
  }>;
  isLoop: boolean;
  parentTableIdx?: number;
  listColName?: string;
  listOwnerTableIdx?: number;
  loopGuard?: HostGuardIR;
  /** Parent table host colName that encloses this <List> (e.g. <tbody>) */
  parentHostCol?: string;
  /** Following static host colName in parent table for ordered DOM insertion */
  anchorHostCol?: string;
  itemFields?: Array<{ name: string; type: AtomicType }>;
  hasListIndex?: boolean;
  atomics: Map<
    string,
    {
      colName: string;
      type: AtomicType;
      bitIdx: number;
      wordIdx: number;
      bitMask: number;
      loc?: SourceLoc;
    }
  >;
  records: Map<
    string,
    {
      recColName: string;
      isMemo?: boolean;
      loc?: SourceLoc;
      fields: Array<{ fieldName: string; colName: string; type: AtomicType }>;
    }
  >;
  /** Record colNames that escaped as whole objects and need a lazy-synced __rec_<name> cache col */
  escapedRecords: Set<string>;
  memos: Map<string, { colName: string; type: AtomicType }>;
  lists: Map<string, { colName: string; decl: ListDeclIR }>;
  subscribed: Set<string>;
  branches: FlattenedBranch[];
  hosts: FlattenedHost[];
  resources: FlattenedResource[];
  staticCols: Set<string>;
  /** Ancestor table indices (depth >= 2) requiring a direct __ancId_<idx> u32 foreign-key column */
  ancestorIdCols: Set<number>;
  /** Segment indices belonging to this table in execution order */
  segmentIndices: number[];
}

export interface SystemSegment {
  index: number;
  tableIdx: number;
  name: string;
  /** Init statements run during mount / new-entity init (pure AST with original SourceLocs) */
  initStmts: AstNode[];
  /** Hook steps run during update (and branch init/update) */
  hookSteps: FlattenedHookStep[];
  /** Branch evaluations owned by this segment */
  branchIds: string[];
  /** Branch-guarded init blocks: branchId -> state -> init statements */
  branchInitStmts: Map<string, { then: AstNode[]; else: AstNode[] }>;
  /** List column names initialized in this segment */
  initializedLists: Set<string>;
  /** Hosts owned by this segment */
  hosts: FlattenedHost[];
  /** Resources owned by this segment */
  resources: FlattenedResource[];
}

export interface FlattenedProgram {
  rootComp: ComponentIR;
  rootTable: TableSpec;
  tables: TableSpec[];
  segments: SystemSegment[];
}

export interface ColBitInfo {
  colName: string;
  type: AtomicType;
  wordIdx: number;
  bitMask: number;
  isView: boolean;
  subscribed: boolean;
}

export interface DepMaskEntry {
  tableIdx: number;
  wordIdx: number;
  mask: number;
}

export interface SteadyStep {
  kind: "memo" | "effect" | "sinkDirty";
  guard?: HostGuardIR;
  guardKey: string;
  deps: ColumnRef[];
  depsKey: string;
  depMasks: Map<string, DepMaskEntry>;
  writesSelfMemo: string | null;
  writesSelfMemos?: string[];
  readsSelfCols: Set<string>;
  isPure: boolean;
  usesId: boolean;
  hookStep?: FlattenedHookStep;
  sinkDirtyCol?: string;
  sinkBitMask?: number;
}

export interface SteadyGroup {
  guard?: HostGuardIR;
  guardKey: string;
  deps: ColumnRef[];
  depsKey: string;
  depMasks: Map<string, DepMaskEntry>;
  steps: SteadyStep[];
}

export interface OptimizedProgram extends FlattenedProgram {
  tableDirtyWords: Map<number, number>;
  tableDirtyWordPropCount: Map<string, number>;
  tableDirtyWordHostCount: Map<string, Set<string>>;
  segHasDynamicHostProps: Map<number, boolean>;
  tableHasGuardedHosts: Map<number, boolean>;
  segHasGuardedResources: Map<number, boolean>;
  tableColBits: Map<number, Map<string, ColBitInfo>>;
  tableMaskWordCounts: Map<number, { totalWords: number; baseWords: number }>;
  tableSubscribedMasks: Map<number, number[]>;
}

// ============================================================================
// Pure Codegen & Dependency Helpers
// ============================================================================

export function coerceExprAst(type: AtomicType, exprAst: AstNode): AstNode {
  switch (type) {
    case "bool":
      return b.cond(exprAst, b.lit(1), b.lit(0), exprAst.loc);
    case "i8":
      return b.binary(">>", b.binary("<<", exprAst, b.lit(24)), b.lit(24), exprAst.loc);
    case "u8":
      return b.binary("&", exprAst, b.lit(0xff), exprAst.loc);
    case "i32":
      return b.binary("|", exprAst, b.lit(0), exprAst.loc);
    case "u32":
      return b.binary(">>>", exprAst, b.lit(0), exprAst.loc);
    case "f32":
      return b.call(b.memberChain("Math", "fround"), [exprAst], exprAst.loc);
    case "i64":
      return b.call(b.memberChain("BigInt", "asIntN"), [b.lit(64), exprAst], exprAst.loc);
    case "u64":
      return b.call(b.memberChain("BigInt", "asUintN"), [b.lit(64), exprAst], exprAst.loc);
    case "f64":
      return b.unary("+", exprAst, true, exprAst.loc);
    case "string":
      return b.call("String", [exprAst], exprAst.loc);
  }
}

export function coerceExpr(type: AtomicType, expr: string): string {
  switch (type) {
    case "bool":
      return `((${expr}) ? 1 : 0)`;
    case "i8":
      return `(((${expr}) << 24) >> 24)`;
    case "u8":
      return `((${expr}) & 0xff)`;
    case "i32":
      return `((${expr}) | 0)`;
    case "u32":
      return `((${expr}) >>> 0)`;
    case "f32":
      return `Math.fround(${expr})`;
    case "i64":
      return `BigInt.asIntN(64, ${expr})`;
    case "u64":
      return `BigInt.asUintN(64, ${expr})`;
    case "f64":
      return `+(${expr})`;
    case "string":
      return `String(${expr})`;
  }
}

export function formatColRead(access: string, type: AtomicType): string {
  return type === "bool" ? `(${access} !== 0)` : access;
}

export function branchGenCol(branchId: string, state: 1 | 2): string {
  return `gen_${branchId}_${state === 1 ? "then" : "else"}`;
}

/**
 * Integer & bool TypedArray elements cannot hold NaN or -0,
 * so native `!==` is strictly equivalent to `!Object.is(a, b)` and compiles to 1 CPU instruction.
 */
export function isExactInequalitySafe(type: AtomicType): boolean {
  return type !== "f32" && type !== "f64";
}

export function ensureAncestorIdCol(
  tables: readonly TableSpec[],
  fromTableIdx: number,
  targetTableIdx: number,
): void {
  let curIdx = fromTableIdx;
  while (curIdx !== targetTableIdx) {
    const cur = tables[curIdx];
    if (cur.parentTableIdx === undefined || cur.parentTableIdx === targetTableIdx) {
      break;
    }
    cur.ancestorIdCols.add(targetTableIdx);
    curIdx = cur.parentTableIdx;
  }
}

export function makeAncestorIdExpr(
  tables: readonly TableSpec[],
  targetTableIdx: number,
  fromTableIdx: number,
  rowVar: string,
  idVar: string,
  nested: boolean,
): string {
  if (targetTableIdx === fromTableIdx) {
    return nested
      ? idVar
      : `${tables[fromTableIdx].archVar}.rowToId[${rowVar}]`;
  }
  const fromTable = tables[fromTableIdx];
  const curRow = nested
    ? `${fromTable.archVar}.idToRow[${idVar}]`
    : rowVar;
  if (fromTable.parentTableIdx === targetTableIdx) {
    return `${fromTable.archVar}.cols.__parentId[${curRow}]`;
  }
  ensureAncestorIdCol(tables, fromTableIdx, targetTableIdx);
  return `${fromTable.archVar}.cols.__ancId_${targetTableIdx}[${curRow}]`;
}

export function makeRowIndexExpr(
  tables: readonly TableSpec[],
  targetTableIdx: number,
  fromTableIdx: number,
  rowVar: string,
  idVar: string,
  nested: boolean,
): string {
  const targetTable = tables[targetTableIdx];
  if (targetTableIdx === fromTableIdx) {
    return nested ? `${targetTable.archVar}.idToRow[${idVar}]` : rowVar;
  }
  const fromTable = tables[fromTableIdx];
  const curRow = nested
    ? `${fromTable.archVar}.idToRow[${idVar}]`
    : rowVar;
  let pidExpr: string;
  if (fromTable.parentTableIdx === targetTableIdx) {
    pidExpr = `${fromTable.archVar}.cols.__parentId[${curRow}]`;
  } else {
    ensureAncestorIdCol(tables, fromTableIdx, targetTableIdx);
    pidExpr = `${fromTable.archVar}.cols.__ancId_${targetTableIdx}[${curRow}]`;
  }
  return `${targetTable.archVar}.idToRow[${pidExpr}]`;
}

export function makeRowAccessExpr(
  tables: readonly TableSpec[],
  targetTableIdx: number,
  fromTableIdx: number,
  colName: string,
  rowVar: string,
  idVar: string,
  nested: boolean,
): string {
  const targetTable = tables[targetTableIdx];
  if (targetTableIdx === fromTableIdx) {
    if (nested) {
      return `${targetTable.archVar}.cols.${colName}[${targetTable.archVar}.idToRow[${idVar}]]`;
    }
    return `${targetTable.archVar}.cols.${colName}[${rowVar}]`;
  }
  // Direct O(1) 1-hop cross-table access via __parentId (depth 1) or __ancId_<k> (depth >= 2)
  const fromTable = tables[fromTableIdx];
  const curRow = nested
    ? `${fromTable.archVar}.idToRow[${idVar}]`
    : rowVar;
  let pidExpr: string;
  if (fromTable.parentTableIdx === targetTableIdx) {
    pidExpr = `${fromTable.archVar}.cols.__parentId[${curRow}]`;
  } else {
    ensureAncestorIdCol(tables, fromTableIdx, targetTableIdx);
    pidExpr = `${fromTable.archVar}.cols.__ancId_${targetTableIdx}[${curRow}]`;
  }
  return `${targetTable.archVar}.cols.${colName}[${targetTable.archVar}.idToRow[${pidExpr}]]`;
}

export function hoistLoopAccessesAst(stmts: AstNode[]): {
  decls: AstNode[];
  body: AstNode[];
} {
  const decls: AstNode[] = [];
  const map = new Map<string, string>();
  let seq = 0;

  function getVar(key: string, initNode: AstNode): string {
    let v = map.get(key);
    if (!v) {
      v = `__l${seq++}`;
      map.set(key, v);
      decls.push(b.varDecl("const", v, initNode));
    }
    return v;
  }

  const out: AstNode[] = stmts.map(
    (s) =>
      walk(s as any, {
        enter(node: any) {
          if (
            node.type === "MemberExpression" &&
            !node.computed &&
            node.property?.type === "Identifier"
          ) {
            if (
              node.object?.type === "MemberExpression" &&
              !node.object.computed &&
              node.object.object?.type === "Identifier" &&
              node.object.object.name.endsWith("_Table") &&
              node.object.property?.type === "Identifier" &&
              node.object.property.name === "cols"
            ) {
              const arch = node.object.object.name;
              const col = node.property.name;
              const key = `${arch}.cols.${col}`;
              this.replace(
                b.id(getVar(key, b.memberChain(arch, "cols", col)), node.loc) as any,
              );
              this.skip();
              return;
            }
            if (
              node.object?.type === "Identifier" &&
              node.object.name.endsWith("_Table") &&
              node.property.name === "idToRow"
            ) {
              const arch = node.object.name;
              const key = `${arch}.idToRow`;
              this.replace(
                b.id(getVar(key, b.memberChain(arch, "idToRow")), node.loc) as any,
              );
              this.skip();
              return;
            }
          }
        },
      }) as AstNode,
  );
  return { decls, body: out };
}

export function collectDepMasks(
  deps: readonly ColumnRef[],
  tableColBits: ReadonlyMap<number, ReadonlyMap<string, ColBitInfo>>,
): Map<string, DepMaskEntry> {
  const out = new Map<string, DepMaskEntry>();
  for (const d of deps) {
    const bit = tableColBits.get(d.tableIdx)?.get(d.colName);
    if (!bit) continue;
    const key = `${d.tableIdx}:${bit.wordIdx}`;
    const existing = out.get(key);
    if (existing) {
      existing.mask |= bit.bitMask;
    } else {
      out.set(key, { tableIdx: d.tableIdx, wordIdx: bit.wordIdx, mask: bit.bitMask });
    }
  }
  return out;
}

export function sameMaskMap(
  a: ReadonlyMap<string, DepMaskEntry>,
  b: ReadonlyMap<string, DepMaskEntry>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [k, av] of a) {
    const bv = b.get(k);
    if (!bv || bv.mask !== av.mask) return false;
  }
  return true;
}
