import type { AtomicType } from "levia-js";
import {
  extractMemberAccess,
  findMemberCall,
  hasTopLevelReturn,
  isAtomicExpression,
  parseSnippetWithOxc,
  rewriteTopLevelReturnsToBreak,
} from "./ast.js";
import type {
  AtomicDeclIR,
  ComponentIR,
  ContextDeclIR,
  ContextProviderIR,
  EffectDeclIR,
  ForLoopIR,
  HostGuardIR,
  HostNodeIR,
  IfBranchIR,
  ListDeclIR,
  MemoDeclIR,
} from "./ir.js";
import {
  rewriteScopeAware,
  type NextPolicy,
  type WriteContext,
} from "./rewrite.js";
import { buildCallGraph, traceCallChain } from "./call-graph.js";
import {
  branchGenCol,
  coerceExpr,
  formatColRead,
  makeAncestorIdExpr as planMakeAncestorIdExpr,
  makeRowAccessExpr as planMakeRowAccessExpr,
  type ColumnRef,
  type FlattenedBranch,
  type FlattenedResource,
  type FlattenedHookStep,
  type FlattenedHost,
  type FlattenedHostProp,
  type FlattenedProgram,
  type PropBinding,
  type SystemSegment,
  type TableSpec,
} from "./plan.js";

function checkNoTopLevelListCalls(
  stmtCode: string,
  listNames: ReadonlySet<string>,
): void {
  if (listNames.size === 0) return;
  const { ast } = parseSnippetWithOxc(stmtCode, "body");
  // Walk only at fnDepth === 0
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

export function flattenProgram(
  components: ComponentIR[],
  entryName?: string,
  contextDecls: readonly ContextDeclIR[] = [],
): FlattenedProgram {
  if (components.length === 0) {
    throw new Error("[Levia] No components provided to compileProgram.");
  }

  const compMap = new Map<string, ComponentIR>();
  for (const c of components) compMap.set(c.name, c);

  const contextDeclMap = new Map<string, ContextDeclIR>();
  for (const ctx of contextDecls) contextDeclMap.set(ctx.name, ctx);

  // Entry component: explicit name, or last exported/declared component that isn't only a child
  const childNames = new Set<string>();
  function markChildren(ir: ComponentIR | ForLoopIR): void {
    for (const ch of ir.children ?? []) childNames.add(ch.componentName);
    for (const lp of ir.loops ?? []) markChildren(lp);
  }
  for (const c of components) markChildren(c);

  const rootComp =
    (entryName ? compMap.get(entryName) : undefined) ??
    components.find((c) => !childNames.has(c.name)) ??
    components[components.length - 1];

  const tables: TableSpec[] = [];
  const segments: SystemSegment[] = [];
  const setterInitHooks: Array<{
    table: TableSpec;
    colName: string;
    bucket: string[];
    insertAt: number;
  }> = [];
  let uidCounter = 0;

  function createTable(opts: {
    name: string;
    isLoop: boolean;
    parentTableIdx?: number;
    listColName?: string;
    listOwnerTableIdx?: number;
    loopGuard?: HostGuardIR;
    parentHostCol?: string;
    itemFields?: Array<{ name: string; type: AtomicType }>;
    hasListIndex?: boolean;
  }): TableSpec {
    const idx = tables.length;
    const t: TableSpec = {
      index: idx,
      name: opts.name,
      archVar: `${opts.name}_Table`,
      isLoop: opts.isLoop,
      parentTableIdx: opts.parentTableIdx,
      listColName: opts.listColName,
      listOwnerTableIdx: opts.listOwnerTableIdx,
      loopGuard: opts.loopGuard,
      parentHostCol: opts.parentHostCol,
      itemFields: opts.itemFields,
      ...(opts.hasListIndex ? { hasListIndex: true } : {}),
      atomics: new Map(),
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
      name: suffix ? `${table.name}_${suffix}` : `${table.name}_seg${table.segmentIndices.length}`,
      initLines: [],
      hookSteps: [],
      branchIds: [],
      branchInitLines: new Map(),
      hosts: [],
      resources: [],
    };
    segments.push(seg);
    table.segmentIndices.push(idx);
    return seg;
  }

  // Scope environment for rewriting expressions inside an expanded component instance
  interface InstanceScope {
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
    /** Local state setter name -> local atomic state name */
    localSetters: Map<string, string>;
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

  function makeAncestorIdExpr(
    targetTableIdx: number,
    fromTableIdx: number,
    rowVar: string,
    idVar: string,
    nested: boolean,
  ): string {
    return planMakeAncestorIdExpr(
      tables,
      targetTableIdx,
      fromTableIdx,
      rowVar,
      idVar,
      nested,
    );
  }

  function makeRowAccessExpr(
    targetTableIdx: number,
    fromTableIdx: number,
    colName: string,
    rowVar: string,
    idVar: string,
    nested: boolean,
  ): string {
    return planMakeRowAccessExpr(
      tables,
      targetTableIdx,
      fromTableIdx,
      colName,
      rowVar,
      idVar,
      nested,
    );
  }

  function rewriteInScope(
    source: string,
    kind: "expr" | "body",
    scope: InstanceScope,
    opts: {
      mode: "system" | "mount";
      rowVar: string;
      idVar: string;
      nextPolicy: NextPolicy;
      nextPolicyContext?: string;
      forbidMutableLocalsContext?: string;
      shadowNames?: ReadonlySet<string>;
      branchGuard?: HostGuardIR;
      /** For mount: local statics can be read directly as JS variables */
      directMountLocals?: ReadonlySet<string>;
      /** Prefix for local JS variables in init block to avoid collisions */
      localJsPrefix?: string;
      /** Wrap top-level return statements in an IIFE (default true for system mode) */
      wrapEarlyReturn?: boolean;
    },
  ): { code: string; deps: ColumnRef[]; usesId: boolean } {
    const { ast, text, unwrap } = parseSnippetWithOxc(source, kind);
    const depsMap = new Map<string, ColumnRef>();
    let usesId = false;

    const reactiveVars = new Set<string>([
      ...scope.localReactive.keys(),
      ...scope.localLists.keys(),
      ...scope.localResources.keys(),
      ...scope.localStatics.keys(),
      ...(scope.propsParam ? [scope.propsParam] : []),
      ...Object.keys(scope.propsDestructured ?? {}),
      ...(scope.contextVars ? scope.contextVars.keys() : []),
      ...(scope.destructuredContexts ? scope.destructuredContexts.keys() : []),
      ...(scope.loopItem ? [scope.loopItem.itemName] : []),
      ...(scope.loopItem?.indexName ? [scope.loopItem.indexName] : []),
    ]);
    const setterVars = new Map<string, string>();
    const setterRefMap = new Map<string, ColumnRef>();
    for (const [setterName, stateName] of scope.localSetters) {
      const ref = scope.localReactive.get(stateName);
      if (ref && ref.kind === "atomic") {
        setterVars.set(setterName, stateName);
        setterRefMap.set(stateName, ref);
      }
    }
    if (scope.propsDestructured) {
      for (const [localName, propKey] of Object.entries(scope.propsDestructured)) {
        const b = scope.propBindings.get(propKey);
        if (b?.kind === "setter" && b.colRef) {
          const key = `__setter_prop_${localName}`;
          setterVars.set(localName, key);
          setterRefMap.set(key, b.colRef);
          reactiveVars.delete(localName);
        }
      }
    }
    if (scope.destructuredContexts) {
      for (const [localName, b] of scope.destructuredContexts) {
        if (b.kind === "setter" && b.colRef) {
          const key = `__setter_ctx_${localName}`;
          setterVars.set(localName, key);
          setterRefMap.set(key, b.colRef);
          reactiveVars.delete(localName);
        }
      }
    }
    if (opts.shadowNames) {
      for (const s of opts.shadowNames) {
        reactiveVars.delete(s);
        setterVars.delete(s);
      }
    }
    const readonlyVars = new Set<string>([
      ...scope.localResources.keys(),
      ...Object.keys(scope.propsDestructured ?? {}),
      ...(scope.contextVars ? scope.contextVars.keys() : []),
      ...(scope.destructuredContexts ? scope.destructuredContexts.keys() : []),
    ]);
    for (const [k, ref] of scope.localReactive) {
      if (ref.kind !== "atomic") readonlyVars.add(k);
    }
    const mutableLocals = new Set<string>();
    for (const [k, info] of scope.localStatics) {
      if (info.mutable) mutableLocals.add(k);
    }

    function recordDep(ref: ColumnRef): void {
      const key = `${ref.tableIdx}:${ref.colName}`;
      if (!depsMap.has(key)) depsMap.set(key, ref);
    }

    function emitSetterValueForRef(ref: ColumnRef, nested: boolean): string {
      const targetTable = tables[ref.tableIdx];
      const setterCol = `__setter_${ref.colName}`;
      targetTable.staticCols.add(setterCol);
      if (nested) usesId = true;
      return makeRowAccessExpr(
        ref.tableIdx,
        scope.table.index,
        setterCol,
        opts.rowVar,
        opts.idVar,
        nested,
      );
    }

    function emitPropBindingAccess(
      binding: PropBinding,
      nested: boolean,
    ): string {
      if (binding.kind === "reactive" && binding.colRef) {
        recordDep(binding.colRef);
        if (nested) usesId = true;
        const acc = makeRowAccessExpr(
          binding.colRef.tableIdx,
          scope.table.index,
          binding.colRef.colName,
          opts.rowVar,
          opts.idVar,
          nested,
        );
        return formatColRead(acc, binding.colRef.type);
      }
      if (binding.kind === "setter" && binding.colRef) {
        return emitSetterValueForRef(binding.colRef, nested);
      }
      if (binding.emitAccess) {
        if (nested) usesId = true;
        return binding.emitAccess(
          scope.table.index,
          opts.rowVar,
          opts.idVar,
          nested,
          opts.mode,
        );
      }
      return opts.mode === "mount"
        ? binding.parentMountExpr
        : binding.parentExpr;
    }

    function emitRootStaticPropAccess(
      propKey: string,
      nested: boolean,
    ): string {
      const rootT = tables[0];
      if (scope.prefix === "" && scope.table.index === 0) {
        if (opts.mode === "mount" && !nested) {
          return `${scope.propsParam}.${propKey}`;
        }
        const colName = `__static_${scope.propsParam}$${propKey}`;
        rootT.staticCols.add(colName);
        if (nested) usesId = true;
        return makeRowAccessExpr(
          0,
          scope.table.index,
          colName,
          opts.rowVar,
          opts.idVar,
          nested,
        );
      }
      const colName = `__static_${scope.propsParam}$${propKey}`;
      rootT.staticCols.add(colName);
      if (nested) usesId = true;
      return makeRowAccessExpr(
        0,
        scope.table.index,
        colName,
        opts.rowVar,
        opts.idVar,
        nested,
      );
    }

    function emitRead(name: string, nested: boolean): string {
      if (scope.loopItem?.indexName && name === scope.loopItem.indexName) {
        if (nested) usesId = true;
        return makeRowAccessExpr(
          scope.table.index,
          scope.table.index,
          "__listIndex",
          opts.rowVar,
          opts.idVar,
          nested,
        );
      }
      const ref = scope.localReactive.get(name);
      if (ref) {
        recordDep(ref);
        if (nested) usesId = true;
        const acc = makeRowAccessExpr(
          ref.tableIdx,
          scope.table.index,
          ref.colName,
          opts.rowVar,
          opts.idVar,
          nested,
        );
        return formatColRead(acc, ref.type);
      }
      const lst = scope.localLists.get(name);
      if (lst) {
        if (nested) usesId = true;
        return makeRowAccessExpr(
          lst.tableIdx,
          scope.table.index,
          lst.colName,
          opts.rowVar,
          opts.idVar,
          nested,
        );
      }
      const resRef = scope.localResources.get(name);
      if (resRef) {
        if (nested) usesId = true;
        return makeRowAccessExpr(
          resRef.tableIdx,
          scope.table.index,
          resRef.colName,
          opts.rowVar,
          opts.idVar,
          nested,
        );
      }
      const st = scope.localStatics.get(name);
      if (st) {
        if (
          st.tableIdx === scope.table.index &&
          opts.mode === "mount" &&
          opts.directMountLocals?.has(name)
        ) {
          return `${opts.localJsPrefix ?? ""}${name}`;
        }
        tables[st.tableIdx].staticCols.add(st.colName);
        if (nested) usesId = true;
        const acc = makeRowAccessExpr(
          st.tableIdx,
          scope.table.index,
          st.colName,
          opts.rowVar,
          opts.idVar,
          nested,
        );
        return st.mutable ? `${acc}.value` : acc;
      }
      if (name === scope.propsParam) {
        // Fallback when entire props object is referenced
        return scope.propsParam;
      }
      const ctxBinding = scope.destructuredContexts?.get(name);
      if (ctxBinding) {
        return emitPropBindingAccess(ctxBinding, nested);
      }
      const destructuredPropKey = scope.propsDestructured?.[name];
      if (destructuredPropKey !== undefined) {
        const binding = scope.propBindings.get(destructuredPropKey);
        if (binding) return emitPropBindingAccess(binding, nested);
        if (scope.propsParam) {
          return emitRootStaticPropAccess(destructuredPropKey, nested);
        }
      }
      return name;
    }

    const activeGuard = opts.branchGuard ?? scope.guard;

    function emitCheckedExternalCall(
      table: TableSpec,
      fnName: string,
      extraArg: string,
    ): string {
      usesId = true;
      const curTable = scope.table;
      const guardCheck = activeGuard
        ? ` && ${curTable.archVar}.cols.${branchGenCol(activeGuard.branchId, activeGuard.state)}[${curTable.archVar}.idToRow[${opts.idVar}]] === __myGen_${activeGuard.branchId}`
        : "";
      if (table.index !== curTable.index) {
        const targetIdExpr = makeAncestorIdExpr(
          table.index,
          curTable.index,
          opts.rowVar,
          opts.idVar,
          true,
        );
        return `(${curTable.archVar}.alive[${opts.idVar}] !== 0 && ${curTable.archVar}.gen[${opts.idVar}] === __myGen${guardCheck} && ((__tid) => ${fnName}(__tid, ${table.archVar}.gen[__tid], ${extraArg}))(${targetIdExpr}))`;
      }
      if (activeGuard) {
        return `(${curTable.archVar}.alive[${opts.idVar}] !== 0 && ${curTable.archVar}.gen[${opts.idVar}] === __myGen${guardCheck} && ${fnName}(${opts.idVar}, __myGen, ${extraArg}))`;
      }
      return `${fnName}(${opts.idVar}, __myGen, ${extraArg})`;
    }

    function emitAssign(
      name: string,
      _op: string,
      rhs: string,
      writeCtx: WriteContext,
    ): string {
      const ref = setterRefMap.get(name) ?? scope.localReactive.get(name);
      if (!ref || ref.kind !== "atomic") {
        throw new Error(`[Levia] Cannot write to read-only value "${name}".`);
      }
      const targetTable = tables[ref.tableIdx];
      const inline = writeCtx === "pipeline";
      const valExpr = rhs;
      if (inline) {
        const nextAcc = makeRowAccessExpr(
          ref.tableIdx,
          scope.table.index,
          `${ref.colName}__next`,
          opts.rowVar,
          opts.idVar,
          false,
        );
        const aMeta = targetTable.atomics.get(ref.colName)!;
        if (opts.mode === "system") {
          const markExpr =
            ref.tableIdx === scope.table.index
              ? targetTable.isLoop
                ? `__sm${aMeta.wordIdx} |= ${aMeta.bitMask}, ${targetTable.name}_stagedSel.mark(${opts.rowVar}, count)`
                : `__sm${aMeta.wordIdx} |= ${aMeta.bitMask}`
              : targetTable.isLoop
                ? `${targetTable.name}_stagedColMask${aMeta.wordIdx} |= ${aMeta.bitMask}, ${targetTable.name}_stagedSel.markAll()`
                : `${targetTable.name}_stagedColMask${aMeta.wordIdx} |= ${aMeta.bitMask}`;
          return `(${nextAcc} = ${coerceExpr(ref.type, valExpr)}, ${markExpr}, __dirty = true)`;
        }
        const mountSelMark = targetTable.isLoop
          ? `, ${targetTable.name}_stagedSel.mark(${opts.rowVar}, ${targetTable.archVar}.count)`
          : "";
        return `(${nextAcc} = ${coerceExpr(ref.type, valExpr)}, ${targetTable.name}_stagedColMask${aMeta.wordIdx} |= ${aMeta.bitMask}${mountSelMark}, scheduleFlush())`;
      }
      return emitCheckedExternalCall(
        targetTable,
        `${targetTable.name}_set_${ref.colName}`,
        valExpr,
      );
    }

    function emitUpdateFn(
      name: string,
      fnCode: string,
      writeCtx: WriteContext,
    ): string {
      const ref = setterRefMap.get(name) ?? scope.localReactive.get(name);
      if (!ref || ref.kind !== "atomic") {
        throw new Error(`[Levia] Cannot update read-only value "${name}".`);
      }
      const targetTable = tables[ref.tableIdx];
      if (writeCtx === "pipeline") {
        const nextAcc = makeRowAccessExpr(
          ref.tableIdx,
          scope.table.index,
          `${ref.colName}__next`,
          opts.rowVar,
          opts.idVar,
          false,
        );
        const prevRead = formatColRead(nextAcc, ref.type);
        const aMeta = targetTable.atomics.get(ref.colName)!;
        if (opts.mode === "system") {
          const markExpr =
            ref.tableIdx === scope.table.index
              ? targetTable.isLoop
                ? `__sm${aMeta.wordIdx} |= ${aMeta.bitMask}, ${targetTable.name}_stagedSel.mark(${opts.rowVar}, count)`
                : `__sm${aMeta.wordIdx} |= ${aMeta.bitMask}`
              : targetTable.isLoop
                ? `${targetTable.name}_stagedColMask${aMeta.wordIdx} |= ${aMeta.bitMask}, ${targetTable.name}_stagedSel.markAll()`
                : `${targetTable.name}_stagedColMask${aMeta.wordIdx} |= ${aMeta.bitMask}`;
          return `(${nextAcc} = ${coerceExpr(ref.type, `(${fnCode})(${prevRead})`)}, ${markExpr}, __dirty = true)`;
        }
        const mountSelMark = targetTable.isLoop
          ? `, ${targetTable.name}_stagedSel.mark(${opts.rowVar}, ${targetTable.archVar}.count)`
          : "";
        return `(${nextAcc} = ${coerceExpr(ref.type, `(${fnCode})(${prevRead})`)}, ${targetTable.name}_stagedColMask${aMeta.wordIdx} |= ${aMeta.bitMask}${mountSelMark}, scheduleFlush())`;
      }
      return emitCheckedExternalCall(
        targetTable,
        `${targetTable.name}_update_${ref.colName}`,
        fnCode,
      );
    }

    function resolveMemberSetter(
      objName: string,
      propName: string,
    ): string | undefined {
      if (scope.propsParam && objName === scope.propsParam) {
        const b = scope.propBindings.get(propName);
        if (b?.kind === "setter" && b.colRef) {
          const key = `__setter_mprop_${propName}`;
          setterRefMap.set(key, b.colRef);
          return key;
        }
      }
      const ctxMap = scope.contextVars?.get(objName);
      if (ctxMap) {
        const b = ctxMap.get(propName);
        if (b?.kind === "setter" && b.colRef) {
          const key = `__setter_mctx_${objName}_${propName}`;
          setterRefMap.set(key, b.colRef);
          return key;
        }
      }
      return undefined;
    }

    function emitSetterValue(key: string, nested: boolean): string {
      const ref = setterRefMap.get(key) ?? scope.localReactive.get(key);
      if (!ref || ref.kind !== "atomic") {
        throw new Error(`[Levia] Unknown state setter "${key}".`);
      }
      return emitSetterValueForRef(ref, nested);
    }

    const res = rewriteScopeAware(ast, text, {
      reactiveVars,
      setterVars,
      resolveMemberSetter,
      readonlyVars,
      mutableLocals,
      propsName: scope.propsParam,
      initialWriteContext:
        opts.nextPolicy === "callback" && !opts.branchGuard
          ? "pipeline"
          : "external",
      nextPolicy: opts.nextPolicy,
      nextPolicyContext: opts.nextPolicyContext,
      forbidMutableLocalsContext: opts.forbidMutableLocalsContext,
      emitRead,
      emitAssign,
      emitUpdateFn,
      emitSetterValue,
      emitField(objName, propKey, nested) {
        // Loop item field access: item.id / item.x
        if (scope.loopItem && objName === scope.loopItem.itemName) {
          if (nested) usesId = true;
          if (propKey === "id") {
            return makeRowAccessExpr(
              scope.table.index,
              scope.table.index,
              "__listItemId",
              opts.rowVar,
              opts.idVar,
              nested,
            );
          }
          const fType = scope.loopItem.fields.get(propKey);
          if (fType) {
            const acc = makeRowAccessExpr(
              scope.table.index,
              scope.table.index,
              `__item_${propKey}`,
              opts.rowVar,
              opts.idVar,
              nested,
            );
            return formatColRead(acc, fType);
          }
          return undefined;
        }

        // Context whole-object access: theme.color
        const ctxMap = scope.contextVars?.get(objName);
        if (ctxMap) {
          const binding = ctxMap.get(propKey);
          if (!binding) {
            throw new Error(
              `[Levia] Unknown context property "${objName}.${propKey}".`,
            );
          }
          return emitPropBindingAccess(binding, nested);
        }

        // Props access: props.foo
        if (scope.propsParam && objName === scope.propsParam) {
          const binding = scope.propBindings.get(propKey);
          if (binding) {
            return emitPropBindingAccess(binding, nested);
          }
          return emitRootStaticPropAccess(propKey, nested);
        }
        return undefined;
      },
    });

    let code = unwrap(res.code);
    const hasExternalWrite = [...res.writes.values()].some((s) =>
      s.has("external"),
    );
    const shouldWrapReturn = opts.wrapEarlyReturn ?? opts.mode === "system";
    if (shouldWrapReturn && kind === "body" && hasTopLevelReturn(ast)) {
      code = rewriteTopLevelReturnsToBreak(code);
    }
    if (opts.mode === "system" && kind === "body") {
      if (hasExternalWrite) {
        usesId = true;
        code = `const __myGen = ${scope.table.archVar}.gen[${opts.idVar}]; ${code}`;
      }
    }

    return { code, deps: [...depsMap.values()], usesId };
  }

  function getInitBucket(seg: SystemSegment, guard: HostGuardIR | undefined): string[] {
    if (!guard) return seg.initLines;
    let bucket = seg.branchInitLines.get(guard.branchId);
    if (!bucket) {
      bucket = { then: [], else: [] };
      seg.branchInitLines.set(guard.branchId, bucket);
    }
    return guard.state === 1 ? bucket.then : bucket.else;
  }

  // Helper to resolve a parent expression passed as a prop to a child component
  function resolveChildPropBinding(
    propName: string,
    propExpr: string,
    expectedKind: "reactive" | "plain",
    expectedScalarType: AtomicType | undefined,
    isEvent: boolean,
    parentScope: InstanceScope,
    childCompName: string,
    parentCallGraph: ReturnType<typeof buildCallGraph>,
    parentReactiveNames: ReadonlySet<string>,
    parentListNames: ReadonlySet<string>,
    frozenCtx: {
      table: TableSpec;
      seg: SystemSegment;
      guard: HostGuardIR | undefined;
      childPrefix: string;
      insertAt: number;
    },
  ): PropBinding {
    const trimmed = propExpr.trim();

    // Check Reactive<T> prop contract (Design 5.2: direct reactive column reference only, exact bit-width match)
    if (expectedKind === "reactive") {
      // Case 1: local source or memo identifier
      const direct = parentScope.localReactive.get(trimmed);
      if (direct) {
        if (expectedScalarType && direct.type !== expectedScalarType) {
          throw new Error(
            `[Levia] Reactive prop "${propName}" on <${childCompName}> expects Reactive<${expectedScalarType}>, but received Reactive<${direct.type}>.`,
          );
        }
        return {
          kind: "reactive",
          colRef: direct,
          parentExpr: trimmed,
          parentMountExpr: trimmed,
        };
      }
      // Case 2: forwarded Reactive<T> prop from grandparent (props.foo)
      if (
        parentScope.propsParam &&
        trimmed.startsWith(`${parentScope.propsParam}.`)
      ) {
        const key = trimmed.slice(parentScope.propsParam.length + 1);
        const gp = parentScope.propBindings.get(key);
        if (gp && gp.kind === "reactive" && gp.colRef) {
          if (expectedScalarType && gp.colRef.type !== expectedScalarType) {
            throw new Error(
              `[Levia] Reactive prop "${propName}" on <${childCompName}> expects Reactive<${expectedScalarType}>, but received Reactive<${gp.colRef.type}>.`,
            );
          }
          return gp;
        }
      }
      // Case 3: forwarded destructured Reactive<T> prop (foo)
      const destPropKey = parentScope.propsDestructured?.[trimmed];
      if (destPropKey !== undefined) {
        const gp = parentScope.propBindings.get(destPropKey);
        if (gp && gp.kind === "reactive" && gp.colRef) {
          if (expectedScalarType && gp.colRef.type !== expectedScalarType) {
            throw new Error(
              `[Levia] Reactive prop "${propName}" on <${childCompName}> expects Reactive<${expectedScalarType}>, but received Reactive<${gp.colRef.type}>.`,
            );
          }
          return gp;
        }
      }
      // Case 4: forwarded destructured Context Reactive<T> field (color)
      const destCtx = parentScope.destructuredContexts?.get(trimmed);
      if (destCtx && destCtx.kind === "reactive" && destCtx.colRef) {
        if (expectedScalarType && destCtx.colRef.type !== expectedScalarType) {
          throw new Error(
            `[Levia] Reactive prop "${propName}" on <${childCompName}> expects Reactive<${expectedScalarType}>, but received Reactive<${destCtx.colRef.type}>.`,
          );
        }
        return destCtx;
      }
      // Case 5: forwarded whole-object Context Reactive<T> field (theme.color)
      const dotIdx = trimmed.indexOf(".");
      if (dotIdx > 0 && parentScope.contextVars) {
        const objName = trimmed.slice(0, dotIdx);
        const fieldName = trimmed.slice(dotIdx + 1);
        const ctxBinding = parentScope.contextVars.get(objName)?.get(fieldName);
        if (ctxBinding && ctxBinding.kind === "reactive" && ctxBinding.colRef) {
          if (expectedScalarType && ctxBinding.colRef.type !== expectedScalarType) {
            throw new Error(
              `[Levia] Reactive prop "${propName}" on <${childCompName}> expects Reactive<${expectedScalarType}>, but received Reactive<${ctxBinding.colRef.type}>.`,
            );
          }
          return ctxBinding;
        }
      }
      throw new Error(
        `[Levia] Reactive prop "${propName}" on <${childCompName}> cannot accept expression "${trimmed}". Pass a useState, useMemo, or Reactive<T> prop directly.`,
      );
    }

    // Plain (init-frozen) or callback prop
    // Special case: <List> item.id — maps directly to __listItemId column with zero extra columns
    if (
      parentScope.loopItem &&
      trimmed === `${parentScope.loopItem.itemName}.id`
    ) {
      const tableIdx = parentScope.table.index;
      return {
        kind: "listId",
        parentExpr: `${parentScope.table.archVar}.cols.__listItemId[__r]`,
        parentMountExpr: `${parentScope.table.archVar}.cols.__listItemId[__r]`,
        emitAccess: (fromIdx, rowVar, idVar, nested) =>
          makeRowAccessExpr(tableIdx, fromIdx, "__listItemId", rowVar, idVar, nested),
      };
    }

    // Special case: <List> live index parameter (index) — reads live __listIndex column directly
    if (
      parentScope.loopItem?.indexName &&
      trimmed === parentScope.loopItem.indexName
    ) {
      const tableIdx = parentScope.table.index;
      const directRead = `${parentScope.table.archVar}.cols.__listIndex[__r]`;
      return {
        kind: "plain",
        parentExpr: directRead,
        parentMountExpr: directRead,
        emitAccess: (fromIdx, rowVar, idVar, nested) =>
          makeRowAccessExpr(tableIdx, fromIdx, "__listIndex", rowVar, idVar, nested),
      };
    }

    // Special case: <For> item field (item.x) — immutable initial data, naturally frozen with zero extra columns
    if (
      parentScope.loopItem &&
      trimmed.startsWith(`${parentScope.loopItem.itemName}.`)
    ) {
      const fieldName = trimmed.slice(parentScope.loopItem.itemName.length + 1);
      const fType = parentScope.loopItem.fields.get(fieldName);
      if (fType) {
        const tableIdx = parentScope.table.index;
        const directRead = formatColRead(
          `${parentScope.table.archVar}.cols.__item_${fieldName}[__r]`,
          fType,
        );
        return {
          kind: "plain",
          parentExpr: directRead,
          parentMountExpr: directRead,
          emitAccess: (fromIdx, rowVar, idVar, nested) =>
            formatColRead(
              makeRowAccessExpr(
                tableIdx,
                fromIdx,
                `__item_${fieldName}`,
                rowVar,
                idVar,
                nested,
              ),
              fType,
            ),
        };
      }
    }

    // Zero-closure setter prop forwarding across component & <List> / Context boundaries
    const directSetterState = parentScope.localSetters.get(trimmed);
    if (directSetterState) {
      const colRef = parentScope.localReactive.get(directSetterState);
      if (colRef && colRef.kind === "atomic") {
        return {
          kind: "setter",
          colRef,
          parentExpr: "",
          parentMountExpr: "",
          mutatesState: true,
        };
      }
    }
    if (
      parentScope.propsParam &&
      trimmed.startsWith(`${parentScope.propsParam}.`)
    ) {
      const key = trimmed.slice(parentScope.propsParam.length + 1);
      if (/^\w+$/.test(key)) {
        const gp = parentScope.propBindings.get(key);
        if (gp?.kind === "setter" && gp.colRef) return gp;
      }
    }
    const setterDestPropKey = parentScope.propsDestructured?.[trimmed];
    if (setterDestPropKey !== undefined) {
      const gp = parentScope.propBindings.get(setterDestPropKey);
      if (gp?.kind === "setter" && gp.colRef) return gp;
    }
    const setterDestCtx = parentScope.destructuredContexts?.get(trimmed);
    if (setterDestCtx?.kind === "setter" && setterDestCtx.colRef) {
      return setterDestCtx;
    }
    const setterDotIdx = trimmed.indexOf(".");
    if (setterDotIdx > 0 && parentScope.contextVars) {
      const objName = trimmed.slice(0, setterDotIdx);
      const fieldName = trimmed.slice(setterDotIdx + 1);
      const ctxBinding = parentScope.contextVars.get(objName)?.get(fieldName);
      if (ctxBinding?.kind === "setter" && ctxBinding.colRef) {
        return ctxBinding;
      }
    }

    const trace = traceCallChain(
      trimmed,
      "expr",
      parentCallGraph,
      parentReactiveNames,
      parentListNames,
      parentScope.localSetters,
    );
    const mutatesState =
      trace.setterViolations.length > 0 || trace.listViolations.length > 0;

    // Special case: passing list.remove directly (shared function reference)
    const memberAccess = extractMemberAccess(trimmed);
    if (
      memberAccess &&
      memberAccess.property === "remove" &&
      parentScope.localLists.has(memberAccess.object)
    ) {
      const lst = parentScope.localLists.get(memberAccess.object)!;
      return {
        kind: "callback",
        parentExpr: `${tables[lst.tableIdx].archVar}.cols.${lst.colName}[__r].remove`,
        parentMountExpr: `${tables[lst.tableIdx].archVar}.cols.${lst.colName}[__r].remove`,
        emitAccess: (fromIdx, rowVar, idVar, nested) =>
          `${makeRowAccessExpr(lst.tableIdx, fromIdx, lst.colName, rowVar, idVar, nested)}.remove`,
        mutatesState: true,
      };
    }

    // Special case: forwarding non-reactive parent props.foo (or destructured prop / context field) to a child component
    if (
      parentScope.propsParam &&
      trimmed.startsWith(`${parentScope.propsParam}.`)
    ) {
      const key = trimmed.slice(parentScope.propsParam.length + 1);
      if (/^\w+$/.test(key)) {
        const gp = parentScope.propBindings.get(key);
        if (gp && gp.kind !== "reactive") return gp;
        if (!gp) {
          const colName = `__static_${parentScope.propsParam}$${key}`;
          tables[0].staticCols.add(colName);
          return {
            kind: isEvent ? "callback" : "plain",
            parentExpr: `${tables[0].archVar}.cols.${colName}[__r]`,
            parentMountExpr: `${tables[0].archVar}.cols.${colName}[__r]`,
            emitAccess: (fromIdx, rowVar, idVar, nested) =>
              makeRowAccessExpr(0, fromIdx, colName, rowVar, idVar, nested),
            mutatesState,
          };
        }
      }
    }
    const plainDestPropKey = parentScope.propsDestructured?.[trimmed];
    if (plainDestPropKey !== undefined) {
      const gp = parentScope.propBindings.get(plainDestPropKey);
      if (gp && gp.kind !== "reactive") return gp;
      if (!gp && parentScope.propsParam) {
        const colName = `__static_${parentScope.propsParam}$${plainDestPropKey}`;
        tables[0].staticCols.add(colName);
        return {
          kind: isEvent ? "callback" : "plain",
          parentExpr: `${tables[0].archVar}.cols.${colName}[__r]`,
          parentMountExpr: `${tables[0].archVar}.cols.${colName}[__r]`,
          emitAccess: (fromIdx, rowVar, idVar, nested) =>
            makeRowAccessExpr(0, fromIdx, colName, rowVar, idVar, nested),
          mutatesState,
        };
      }
    }
    const plainDestCtx = parentScope.destructuredContexts?.get(trimmed);
    if (plainDestCtx && plainDestCtx.kind !== "reactive") {
      return plainDestCtx;
    }
    const plainDotIdx = trimmed.indexOf(".");
    if (plainDotIdx > 0 && parentScope.contextVars) {
      const objName = trimmed.slice(0, plainDotIdx);
      const fieldName = trimmed.slice(plainDotIdx + 1);
      const ctxBinding = parentScope.contextVars.get(objName)?.get(fieldName);
      if (ctxBinding && ctxBinding.kind !== "reactive") return ctxBinding;
    }

    const sysRes = rewriteInScope(trimmed, "expr", parentScope, {
      mode: "system",
      rowVar: "__r",
      idVar: "__id",
      nextPolicy: isEvent ? "callback" : "readonly",
      nextPolicyContext: "prop binding",
      branchGuard: isEvent ? frozenCtx.guard : undefined,
    });
    const mountRes = rewriteInScope(trimmed, "expr", parentScope, {
      mode: "mount",
      rowVar: "__r",
      idVar: "__id",
      nextPolicy: isEvent ? "callback" : "readonly",
      nextPolicyContext: "prop binding",
      branchGuard: isEvent ? frozenCtx.guard : undefined,
    });
    const wrapExpr = (code: string) =>
      isAtomicExpression(code) ? code : `(${code})`;

    // If a reactive value/expression is passed to a plain (non-Reactive) prop,
    // freeze a snapshot on mount (lazily allocates a static column only if read post-mount).
    if (!isEvent && sysRes.deps.length > 0) {
      const frozenCol = `__frozen_${frozenCtx.childPrefix}${propName}`;
      let materialized = false;
      const mountSnapshotExpr = wrapExpr(mountRes.code);
      const sysSnapshotExpr = wrapExpr(sysRes.code);
      return {
        kind: "frozen",
        parentExpr: sysSnapshotExpr,
        parentMountExpr: mountSnapshotExpr,
        emitAccess: (fromIdx, rowVar, idVar, nested, mode) => {
          if (mode === "mount" && !nested && fromIdx === frozenCtx.table.index) {
            return mountSnapshotExpr;
          }
          if (!materialized) {
            materialized = true;
            frozenCtx.table.staticCols.add(frozenCol);
            const bucket = getInitBucket(frozenCtx.seg, frozenCtx.guard);
            const initStmt = `${frozenCtx.table.archVar}.cols.${frozenCol}[__r] = ${sysSnapshotExpr};`;
            bucket.splice(frozenCtx.insertAt, 0, initStmt);
          }
          return makeRowAccessExpr(
            frozenCtx.table.index,
            fromIdx,
            frozenCol,
            rowVar,
            idVar,
            nested,
          );
        },
        mutatesState,
      };
    }

    return {
      kind: isEvent ? "callback" : "plain",
      parentExpr: wrapExpr(sysRes.code),
      parentMountExpr: wrapExpr(mountRes.code),
      mutatesState,
    };
  }

  // BFS queue for <For> loops to maintain Design 5.1.1 breadth-first System order
  interface PendingLoopExpansion {
    loop: ForLoopIR;
    childTable: TableSpec;
    parentScope: InstanceScope;
    parentCallGraph: ReturnType<typeof buildCallGraph>;
    parentReactiveNames: ReadonlySet<string>;
    parentListNames: ReadonlySet<string>;
    ancestors: Set<string>;
  }

  function addInitLine(
    seg: SystemSegment,
    guard: HostGuardIR | undefined,
    line: string,
  ): void {
    if (!guard) {
      seg.initLines.push(line);
    } else {
      let bucket = seg.branchInitLines.get(guard.branchId);
      if (!bucket) {
        bucket = { then: [], else: [] };
        seg.branchInitLines.set(guard.branchId, bucket);
      }
      if (guard.state === 1) bucket.then.push(line);
      else bucket.else.push(line);
    }
  }

  function resolveProviderChain(
    providerId: string | undefined,
    providers: readonly ContextProviderIR[] | undefined,
    baseContexts: ReadonlyMap<string, Map<string, PropBinding>>,
    parentScope: InstanceScope,
    parentCallGraph: ReturnType<typeof buildCallGraph>,
    parentReactiveNames: ReadonlySet<string>,
    parentListNames: ReadonlySet<string>,
    frozenCtx: {
      table: TableSpec;
      seg: SystemSegment;
      guard: HostGuardIR | undefined;
      childPrefix: string;
      insertAt: number;
    },
  ): ReadonlyMap<string, Map<string, PropBinding>> {
    if (!providerId || !providers || providers.length === 0) {
      return baseContexts;
    }
    const provById = new Map<string, ContextProviderIR>();
    for (const p of providers) provById.set(p.id, p);

    const chain: ContextProviderIR[] = [];
    let curId: string | undefined = providerId;
    while (curId) {
      const p = provById.get(curId);
      if (!p) break;
      chain.push(p);
      curId = p.parentProviderId;
    }
    chain.reverse();

    const nextContexts = new Map<string, Map<string, PropBinding>>(baseContexts);
    for (const prov of chain) {
      const decl = contextDeclMap.get(prov.contextName);
      if (!decl) {
        throw new Error(
          `[Levia] Unknown context "${prov.contextName}" in <${prov.contextName}.Provider>. Declare it with createContext<T>().`,
        );
      }
      const fieldBindings = new Map<string, PropBinding>();
      for (const p of prov.props) {
        const fType = decl.fields[p.propName];
        if (!fType) {
          throw new Error(
            `[Levia] Unknown field "${p.propName}" on <${prov.contextName}.Provider>.`,
          );
        }
        fieldBindings.set(
          p.propName,
          resolveChildPropBinding(
            p.propName,
            p.expr,
            fType.kind,
            fType.scalarType,
            Boolean(p.isEvent),
            parentScope,
            `${prov.contextName}.Provider`,
            parentCallGraph,
            parentReactiveNames,
            parentListNames,
            {
              ...frozenCtx,
              childPrefix: `${frozenCtx.childPrefix}ctx_${prov.id}_`,
            },
          ),
        );
      }
      for (const requiredField of Object.keys(decl.fields)) {
        if (!fieldBindings.has(requiredField)) {
          throw new Error(
            `[Levia] <${prov.contextName}.Provider> is missing required field "${requiredField}".`,
          );
        }
      }
      nextContexts.set(prov.contextName, fieldBindings);
    }
    return nextContexts;
  }

  function expandComponent(
    comp: ComponentIR,
    table: TableSpec,
    initialSeg: SystemSegment,
    prefix: string,
    propBindings: Map<string, PropBinding>,
    guard: HostGuardIR | undefined,
    ancestors: Set<string>,
    pendingLoopsOut: PendingLoopExpansion[],
    activeContexts: ReadonlyMap<string, Map<string, PropBinding>>,
    loopItem?: { itemName: string; fields: Map<string, AtomicType> },
    inheritedParentHostCol?: string,
  ): SystemSegment {
    if (ancestors.has(comp.name)) {
      throw new Error(
        `[Levia] Recursive component "${comp.name}" is not supported.`,
      );
    }
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(comp.name);

    const localReactive = new Map<string, ColumnRef>();
    const localSetters = new Map<string, string>();
    const localLists = new Map<string, { tableIdx: number; colName: string; decl: ListDeclIR }>();
    const localResources = new Map<string, { tableIdx: number; colName: string }>();
    const localStatics = new Map<string, { tableIdx: number; colName: string; mutable: boolean }>();

    for (const a of comp.atomics) {
      const colName = `${prefix}${a.name}`;
      const bitIdx = table.atomics.size;
      const wordIdx = Math.floor(bitIdx / 30);
      const bitMask = 1 << (bitIdx % 30);
      table.atomics.set(colName, {
        colName,
        type: a.type,
        bitIdx,
        wordIdx,
        bitMask,
      });
      localReactive.set(a.name, {
        tableIdx: table.index,
        colName,
        type: a.type,
        kind: "atomic",
      });
      if (a.setterName) {
        localSetters.set(a.setterName, a.name);
      }
    }
    for (const m of comp.memos) {
      const colName = `${prefix}${m.name}`;
      table.memos.set(colName, { colName, type: m.type });
      localReactive.set(m.name, {
        tableIdx: table.index,
        colName,
        type: m.type,
        kind: "memo",
      });
    }
    for (const l of comp.lists ?? []) {
      const colName = `${prefix}__list_${l.name}`;
      table.lists.set(colName, { colName, decl: l });
      localLists.set(l.name, { tableIdx: table.index, colName, decl: l });
    }
    for (const step of comp.init ?? []) {
      if (step.kind === "statement") {
        for (const b of step.bindings) {
          localStatics.set(b, {
            tableIdx: table.index,
            colName: `__static_${prefix}${b}`,
            mutable: Boolean(step.mutable),
          });
        }
      }
    }

    const contextVars = new Map<string, Map<string, PropBinding>>();
    const destructuredContexts = new Map<string, PropBinding>();
    for (const ctxUse of comp.contexts ?? []) {
      const bound = activeContexts.get(ctxUse.contextName);
      if (!bound) {
        throw new Error(
          `[Levia] Component "${comp.name}" calls useContext(${ctxUse.contextName}), but no enclosing <${ctxUse.contextName}.Provider> was found.`,
        );
      }
      if (ctxUse.varName) {
        contextVars.set(ctxUse.varName, bound);
      }
      if (ctxUse.destructured) {
        for (const [localName, fieldName] of Object.entries(ctxUse.destructured)) {
          const b = bound.get(fieldName);
          if (!b) {
            throw new Error(
              `[Levia] Unknown field "${fieldName}" destructured from useContext(${ctxUse.contextName}) in "${comp.name}".`,
            );
          }
          destructuredContexts.set(localName, b);
        }
      }
    }

    const scope: InstanceScope = {
      table,
      prefix,
      propsParam: comp.propsParam,
      ...(comp.propsDestructured ? { propsDestructured: comp.propsDestructured } : {}),
      propBindings,
      ...(contextVars.size > 0 ? { contextVars } : {}),
      ...(destructuredContexts.size > 0 ? { destructuredContexts } : {}),
      localReactive,
      localSetters,
      localLists,
      localResources,
      localStatics,
      loopItem,
      guard,
    };

    const allReactiveNames = new Set<string>(localReactive.keys());
    const allListNames = new Set<string>(localLists.keys());
    const initStmtCodes = (comp.init ?? [])
      .filter(
        (s): s is Extract<typeof s, { kind: "statement" }> =>
          s.kind === "statement",
      )
      .map((s) => s.code);

    // Validate no top-level list commands in component initialization statements
    for (const code of initStmtCodes) {
      checkNoTopLevelListCalls(code, allListNames);
    }

    const callGraph = buildCallGraph(
      initStmtCodes,
      allReactiveNames,
      allListNames,
      localSetters,
    );

    // 1. Expand init steps in source order
    const setterInitInsertAt = getInitBucket(initialSeg, guard).length;
    for (const a of comp.atomics) {
      if (a.setterName) {
        setterInitHooks.push({
          table,
          colName: `${prefix}${a.name}`,
          bucket: getInitBucket(initialSeg, guard),
          insertAt: setterInitInsertAt,
        });
      }
    }
    const directMountLocals = new Set<string>();
    const declaredMemos = new Set<string>();
    const memoAnalyzed = new Map<number, FlattenedHookStep>();
    const effectAnalyzed = new Map<number, FlattenedHookStep>();

    const initSteps = comp.init ?? [
      ...comp.atomics.map((_, index) => ({ kind: "atomic" as const, index })),
      ...(comp.pipeline ?? []).map((p) => ({ kind: p.kind, index: p.index })),
    ];

    for (const step of initSteps) {
      if (step.kind === "statement") {
        const res = rewriteInScope(step.code, "body", scope, {
          mode: "mount",
          rowVar: "__r",
          idVar: "__id",
          nextPolicy: "init",
          directMountLocals,
        });
        addInitLine(initialSeg, guard, res.code);
        for (const b of step.bindings) {
          directMountLocals.add(b);
        }
      } else if (step.kind === "list") {
        const l = comp.lists![step.index];
        const colName = localLists.get(l.name)!.colName;
        const fieldsSpec = JSON.stringify(l.fields);
        let initArg = "undefined";
        if (l.initialItemsExpr !== undefined) {
          const res = rewriteInScope(l.initialItemsExpr, "expr", scope, {
            mode: "mount",
            rowVar: "__r",
            idVar: "__id",
            nextPolicy: "init",
            directMountLocals,
          });
          initArg = res.code;
        }
        addInitLine(
          initialSeg,
          guard,
          `${table.archVar}.cols.${colName}[__r] = createList(${fieldsSpec}, ${initArg});`,
        );
      } else if (step.kind === "atomic") {
        const a = comp.atomics[step.index];
        const colName = `${prefix}${a.name}`;
        const res = rewriteInScope(a.initExpr, "expr", scope, {
          mode: "mount",
          rowVar: "__r",
          idVar: "__id",
          nextPolicy: "init",
          directMountLocals,
        });
        const coerced = coerceExpr(a.type, res.code);
        addInitLine(
          initialSeg,
          guard,
          `{ const __v = ${coerced}; ${table.archVar}.cols.${colName}[__r] = __v; ${table.archVar}.cols.${colName}__next[__r] = __v; if (${table.archVar}.cols.${colName}__prev) ${table.archVar}.cols.${colName}__prev[__r] = __v; }`,
        );
      } else if (step.kind === "memo") {
        const m = comp.memos[step.index];
        const colName = `${prefix}${m.name}`;
        const trace = traceCallChain(
          m.expr,
          "expr",
          callGraph,
          allReactiveNames,
          allListNames,
          localSetters,
        );
        if (trace.setterViolations.length > 0) {
          const v = trace.setterViolations[0];
          const via = v.via ? ` via "${v.via}()"` : "";
          throw new Error(
            `[Levia] useMemo "${m.name}" cannot call "${v.setterName}()"${via}.`,
          );
        }
        const sysRes = rewriteInScope(m.expr, "expr", scope, {
          mode: "system",
          rowVar: "__r",
          idVar: "__id",
          nextPolicy: "readonly",
          nextPolicyContext: "useMemo",
        });
        const mountRes = rewriteInScope(m.expr, "expr", scope, {
          mode: "mount",
          rowVar: "__r",
          idVar: "__id",
          nextPolicy: "readonly",
          nextPolicyContext: "useMemo",
          directMountLocals,
        });

        const depsMap = new Map<string, ColumnRef>();
        for (const d of sysRes.deps) depsMap.set(`${d.tableIdx}:${d.colName}`, d);
        for (const rName of trace.reactiveReads) {
          const ref = localReactive.get(rName);
          if (ref) depsMap.set(`${ref.tableIdx}:${ref.colName}`, ref);
        }

        for (const d of depsMap.values()) {
          if (
            d.tableIdx === table.index &&
            d.kind === "memo" &&
            localReactive.get(d.colName.slice(prefix.length))?.colName === d.colName &&
            !declaredMemos.has(d.colName)
          ) {
            throw new Error(
              `[Levia] Hook order violation in "${comp.name}": useMemo "${m.name}" depends on undeclared memo.`,
            );
          }
          tables[d.tableIdx].subscribed.add(d.colName);
        }

        declaredMemos.add(colName);
        const hookStep: FlattenedHookStep = {
          kind: "memo",
          guard,
          colName,
          type: m.type,
          sysCode: sysRes.code,
          mountCode: mountRes.code,
          deps: [...depsMap.values()],
          usesId: sysRes.usesId,
        };
        memoAnalyzed.set(step.index, hookStep);
        initialSeg.hookSteps.push(hookStep);

        const coerced = coerceExpr(m.type, mountRes.code);
        addInitLine(
          initialSeg,
          guard,
          `{ const __v = ${coerced}; ${table.archVar}.cols.${colName}[__r] = __v; if (${table.archVar}.cols.${colName}__prev) ${table.archVar}.cols.${colName}__prev[__r] = __v; }`,
        );
      } else if (step.kind === "effect") {
        const eff = comp.effects[step.index];
        const deps: ColumnRef[] = [];
        for (const dep of eff.deps) {
          if (comp.propsParam && dep.startsWith(`${comp.propsParam}.`)) {
            const propKey = dep.slice(comp.propsParam.length + 1);
            const binding = propBindings.get(propKey);
            if (!binding || binding.kind !== "reactive" || !binding.colRef) {
              throw new Error(
                `[Levia] Unknown reactive prop dependency "${dep}" in "${comp.name}".`,
              );
            }
            deps.push(binding.colRef);
            tables[binding.colRef.tableIdx].subscribed.add(binding.colRef.colName);
          } else if (comp.propsDestructured && dep in comp.propsDestructured) {
            const propKey = comp.propsDestructured[dep];
            const binding = propBindings.get(propKey);
            if (!binding || binding.kind !== "reactive" || !binding.colRef) {
              throw new Error(
                `[Levia] Dependency "${dep}" is a static prop, not Reactive<T>, in "${comp.name}".`,
              );
            }
            deps.push(binding.colRef);
            tables[binding.colRef.tableIdx].subscribed.add(binding.colRef.colName);
          } else if (destructuredContexts.has(dep)) {
            const binding = destructuredContexts.get(dep)!;
            if (binding.kind !== "reactive" || !binding.colRef) {
              throw new Error(
                `[Levia] Dependency "${dep}" is a static context field, not Reactive<T>, in "${comp.name}".`,
              );
            }
            deps.push(binding.colRef);
            tables[binding.colRef.tableIdx].subscribed.add(binding.colRef.colName);
          } else if (dep.includes(".")) {
            const dotIdx = dep.indexOf(".");
            const objName = dep.slice(0, dotIdx);
            const fieldName = dep.slice(dotIdx + 1);
            const ctxMap = contextVars.get(objName);
            const binding = ctxMap?.get(fieldName);
            if (!binding || binding.kind !== "reactive" || !binding.colRef) {
              throw new Error(
                `[Levia] Unknown or non-reactive context dependency "${dep}" in "${comp.name}".`,
              );
            }
            deps.push(binding.colRef);
            tables[binding.colRef.tableIdx].subscribed.add(binding.colRef.colName);
          } else {
            const ref = localReactive.get(dep);
            if (!ref) {
              throw new Error(
                `[Levia] Unknown dependency "${dep}" in useEffect of "${comp.name}".`,
              );
            }
            deps.push(ref);
            tables[ref.tableIdx].subscribed.add(ref.colName);
          }
        }

        const sysRes = rewriteInScope(eff.body, "body", scope, {
          mode: "system",
          rowVar: "__r",
          idVar: "__id",
          nextPolicy: "callback",
        });
        const mountRes = rewriteInScope(eff.body, "body", scope, {
          mode: "mount",
          rowVar: "__r",
          idVar: "__id",
          nextPolicy: "callback",
          directMountLocals,
          wrapEarlyReturn: true,
        });
        const hookStep: FlattenedHookStep = {
          kind: "effect",
          guard,
          sysCode: sysRes.code,
          mountCode: mountRes.code,
          deps,
          usesId: sysRes.usesId,
        };
        effectAnalyzed.set(step.index, hookStep);
        initialSeg.hookSteps.push(hookStep);

        addInitLine(initialSeg, guard, `{ ${mountRes.code} }`);
      } else if (step.kind === "resource") {
        const r = comp.resources![step.index];
        const createRes = rewriteInScope(r.createCode, r.createKind, scope, {
          mode: "mount",
          rowVar: "__r",
          idVar: "__id",
          nextPolicy: "init",
          nextPolicyContext: "useResource create",
          forbidMutableLocalsContext: "useResource()",
          directMountLocals,
        });

        const disposeTrace = traceCallChain(
          r.disposeBody,
          "body",
          callGraph,
          allReactiveNames,
          allListNames,
          localSetters,
        );
        if (disposeTrace.setterViolations.length > 0) {
          const v = disposeTrace.setterViolations[0];
          const via = v.via ? ` via "${v.via}()"` : "";
          throw new Error(
            `[Levia] useResource() dispose cannot call "${v.setterName}()"${via}.`,
          );
        }
        if (disposeTrace.listViolations.length > 0) {
          const v = disposeTrace.listViolations[0];
          const via = v.via ? ` via "${v.via}()"` : "";
          throw new Error(
            `[Levia] useResource() dispose cannot call "${v.listName}.${v.method}()"${via}.`,
          );
        }
        // Check if dispose invokes a mutating prop callback (AST-based, ignores strings/comments)
        if (comp.propsParam) {
          const mutatingPropKeys = new Set<string>();
          for (const [pKey, binding] of propBindings) {
            if (binding.mutatesState) mutatingPropKeys.add(pKey);
          }
          const calledMutatingProp = findMemberCall(
            r.disposeBody,
            comp.propsParam,
            mutatingPropKeys,
          );
          if (calledMutatingProp) {
            throw new Error(
              `[Levia] useResource() dispose cannot invoke mutating prop callback "${comp.propsParam}.${calledMutatingProp}()".`,
            );
          }
        }

        const resIdx = table.resources.length;
        const resCol = `__res_${prefix}${step.index}`;
        const resWordIdx = Math.floor(resIdx / 30);
        const resBitMask = 1 << (resIdx % 30);
        if (r.name) {
          localResources.set(r.name, { tableIdx: table.index, colName: resCol });
        }

        const disposeRes = rewriteInScope(r.disposeBody, "body", scope, {
          mode: "system",
          rowVar: "__r",
          idVar: "__id",
          nextPolicy: "readonly",
          nextPolicyContext: "useResource dispose",
          forbidMutableLocalsContext: "useResource()",
          shadowNames: r.disposeParam ? new Set([r.disposeParam]) : undefined,
        });

        const fr: FlattenedResource = {
          resIdx,
          colName: resCol,
          guard,
          ...(r.disposeParam ? { disposeParam: r.disposeParam } : {}),
          disposeCode: disposeRes.code,
          disposeUsesId: disposeRes.usesId,
        };
        table.resources.push(fr);
        initialSeg.resources.push(fr);

        const createInitExpr =
          r.createKind === "body"
            ? `(() => { ${createRes.code} })()`
            : createRes.code;
        addInitLine(
          initialSeg,
          guard,
          `${table.archVar}.cols.${resCol}[__r] = ${createInitExpr};`,
        );
        addInitLine(
          initialSeg,
          guard,
          `${table.archVar}.cols.__resAlive${resWordIdx}[__r] |= ${resBitMask};`,
        );
      }
    }

    // Record splice position right after this component's own `comp.init` declarations,
    // BEFORE any child component init lines or <List> expansions run in step 2.
    const staticFlushInsertAt = getInitBucket(initialSeg, guard).length;

    // 2. Walk templateOrder: inline static children & <If>, split System on <For>
    let currentSeg = initialSeg;
    const branchIdMap = new Map<string, string>(); // local branchId -> global branchId in table

    function remapGuard(localGuard?: HostGuardIR): HostGuardIR | undefined {
      if (!localGuard) return guard;
      return {
        branchId: branchIdMap.get(localGuard.branchId) ?? localGuard.branchId,
        state: localGuard.state,
      };
    }

    // Pre-register branches in order so parentGuard remapping works
    const order = comp.templateOrder ?? [
      ...(comp.branches ?? []).map((_, index) => ({ kind: "if" as const, index })),
      ...comp.hosts.map((_, index) => ({ kind: "host" as const, index })),
      ...(comp.children ?? []).map((_, index) => ({ kind: "child" as const, index })),
      ...(comp.loops ?? []).map((_, index) => ({ kind: "for" as const, index })),
    ];

    for (const item of order) {
      if (item.kind === "if") {
        const br = comp.branches![item.index];
        const globalBranchId = `${prefix}${br.id}`;
        branchIdMap.set(br.id, globalBranchId);

        const sysRes = rewriteInScope(br.testExpr, "expr", scope, {
          mode: "system",
          rowVar: "__r",
          idVar: "__id",
          nextPolicy: "readonly",
          nextPolicyContext: "template condition",
        });
        const mountRes = rewriteInScope(br.testExpr, "expr", scope, {
          mode: "mount",
          rowVar: "__r",
          idVar: "__id",
          nextPolicy: "readonly",
          nextPolicyContext: "template condition",
          directMountLocals,
        });
        for (const d of sysRes.deps) tables[d.tableIdx].subscribed.add(d.colName);

        const parentGuard = remapGuard(br.parentGuard);
        const fbr: FlattenedBranch = {
          id: globalBranchId,
          tableIdx: table.index,
          segmentIdx: currentSeg.index,
          testSysExpr: sysRes.code,
          testMountExpr: mountRes.code,
          deps: sysRes.deps,
          hasAlternate: br.hasAlternate,
          ...(parentGuard ? { parentGuard } : {}),
        };
        table.branches.push(fbr);
        currentSeg.branchIds.push(globalBranchId);
      } else if (item.kind === "host") {
        const h = comp.hosts[item.index];
        const hGuard = remapGuard(h.guard);
        const props: FlattenedHostProp[] = [];
        for (const p of h.props) {
          const isEvent = Boolean(p.isEvent);
          const sysRes = rewriteInScope(p.expr, "expr", scope, {
            mode: "system",
            rowVar: "__r",
            idVar: "__id",
            nextPolicy: isEvent ? "callback" : "readonly",
            nextPolicyContext: isEvent ? "event handler" : "template binding",
            branchGuard: hGuard,
          });
          const mountRes = rewriteInScope(p.expr, "expr", scope, {
            mode: "mount",
            rowVar: "__r",
            idVar: "__id",
            nextPolicy: isEvent ? "callback" : "readonly",
            nextPolicyContext: isEvent ? "event handler" : "template binding",
            branchGuard: hGuard,
            directMountLocals,
          });
          if (!isEvent) {
            for (const d of sysRes.deps) {
              tables[d.tableIdx].subscribed.add(d.colName);
            }
          }
          props.push({
            propName: p.propName,
            isEvent,
            sysCode: sysRes.code,
            mountCode: mountRes.code,
            deps: isEvent ? [] : sysRes.deps,
          });
        }
        const resolvedParentHostCol = h.parentHostId
          ? `${prefix}${h.parentHostId}`
          : inheritedParentHostCol;
        const fh: FlattenedHost = {
          colName: `${prefix}${h.id}`,
          ...(h.tag ? { tag: h.tag } : {}),
          ...(resolvedParentHostCol ? { parentHostCol: resolvedParentHostCol } : {}),
          tableIdx: table.index,
          segmentIdx: currentSeg.index,
          guard: hGuard,
          props,
        };
        table.hosts.push(fh);
        currentSeg.hosts.push(fh);
      } else if (item.kind === "child") {
        const ch = comp.children![item.index];
        const childComp = compMap.get(ch.componentName);
        if (!childComp) {
          throw new Error(
            `[Levia] Unknown component <${ch.componentName}> referenced in "${comp.name}".`,
          );
        }
        const chGuard = remapGuard(ch.guard);
        const childPrefix = `${prefix}c${uidCounter++}_`;
        const childBindings = new Map<string, PropBinding>();
        const childInitInsertAt = getInitBucket(currentSeg, chGuard).length;
        for (const p of ch.props) {
          const pType = childComp.propTypes?.[p.propName];
          const expectedKind = pType?.kind ?? "plain";
          childBindings.set(
            p.propName,
            resolveChildPropBinding(
              p.propName,
              p.expr,
              expectedKind,
              pType?.scalarType,
              Boolean(p.isEvent),
              scope,
              childComp.name,
              callGraph,
              allReactiveNames,
              allListNames,
              {
                table,
                seg: currentSeg,
                guard: chGuard,
                childPrefix,
                insertAt: childInitInsertAt,
              },
            ),
          );
        }
        const childContexts = resolveProviderChain(
          ch.providerId,
          comp.providers,
          activeContexts,
          scope,
          callGraph,
          allReactiveNames,
          allListNames,
          {
            table,
            seg: currentSeg,
            guard: chGuard,
            childPrefix,
            insertAt: childInitInsertAt,
          },
        );
        const childParentHostCol = ch.parentHostId
          ? `${prefix}${ch.parentHostId}`
          : inheritedParentHostCol;
        currentSeg = expandComponent(
          childComp,
          table,
          currentSeg,
          childPrefix,
          childBindings,
          chGuard,
          nextAncestors,
          pendingLoopsOut,
          childContexts,
          loopItem,
          childParentHostCol,
        );
      } else if (item.kind === "for") {
        const loop = comp.loops![item.index];
        const listInfo = localLists.get(loop.iterableExpr.trim());
        if (!listInfo) {
          throw new Error(
            `[Levia] <List of={${loop.iterableExpr}}> must iterate over a useList() handle declared in "${comp.name}".`,
          );
        }
        const loopGuard = remapGuard(loop.guard);
        const loopParentHostCol = loop.parentHostId
          ? `${prefix}${loop.parentHostId}`
          : inheritedParentHostCol;
        const childTable = createTable({
          name: `${table.name}_${prefix}${loop.id}`,
          isLoop: true,
          parentTableIdx: table.index,
          listColName: listInfo.colName,
          listOwnerTableIdx: table.index,
          loopGuard,
          parentHostCol: loopParentHostCol,
          itemFields: listInfo.decl.fields,
          ...(loop.indexName ? { hasListIndex: true } : {}),
        });

        // Reserve child loop segment right here in execution order (Design 5.1.1: Card1 -> Panel -> Card2)
        const childSeg = createSegment(childTable, "loop");
        const fieldMap = new Map<string, AtomicType>();
        for (const f of listInfo.decl.fields) fieldMap.set(f.name, f.type);

        const loopContexts = resolveProviderChain(
          loop.providerId,
          comp.providers,
          activeContexts,
          scope,
          callGraph,
          allReactiveNames,
          allListNames,
          {
            table,
            seg: currentSeg,
            guard: loopGuard,
            childPrefix: `${prefix}${loop.id}_`,
            insertAt: getInitBucket(currentSeg, loopGuard).length,
          },
        );

        // Expand loop body into childTable & childSeg
        expandLoopBody(
          loop,
          childTable,
          childSeg,
          scope,
          fieldMap,
          callGraph,
          allReactiveNames,
          allListNames,
          nextAncestors,
          pendingLoopsOut,
          loopContexts,
        );

        // Split parent System: subsequent static siblings go into a new segment on parent table!
        currentSeg = createSegment(table, `after_${prefix}${loop.id}`);
      }
    }

    // Now that `templateOrder` (including nested <Child>, <If>, and <List>) has finished
    // discovering every captured local static column, splice their initializations right after
    // this component's own `comp.init` declarations (and BEFORE any child component initLines).
    // Note: root `props.*` static columns are initialized once in `emit.ts` at the top of `App(props)`.
    const staticFlushLines: string[] = [];
    for (const [localName, info] of localStatics) {
      if (table.staticCols.has(info.colName)) {
        const initVal = info.mutable
          ? `{ get value(){return ${localName};}, set value(__v){${localName}=__v;} }`
          : localName;
        staticFlushLines.push(
          `${table.archVar}.cols.${info.colName}[__r] = ${initVal};`,
        );
      }
    }
    if (staticFlushLines.length > 0) {
      getInitBucket(initialSeg, guard).splice(
        staticFlushInsertAt,
        0,
        ...staticFlushLines,
      );
    }

    return currentSeg;
  }

  function expandLoopBody(
    loop: ForLoopIR,
    childTable: TableSpec,
    childSeg: SystemSegment,
    parentScope: InstanceScope,
    fieldMap: Map<string, AtomicType>,
    parentCallGraph: ReturnType<typeof buildCallGraph>,
    parentReactiveNames: ReadonlySet<string>,
    parentListNames: ReadonlySet<string>,
    ancestors: Set<string>,
    pendingLoopsOut: PendingLoopExpansion[],
    activeContexts: ReadonlyMap<string, Map<string, PropBinding>>,
  ): void {
    // Build a synthetic scope for expressions written directly in the <For> JSX body
    const loopScope: InstanceScope = {
      table: childTable,
      prefix: "",
      propsParam: parentScope.propsParam,
      ...(parentScope.propsDestructured
        ? { propsDestructured: parentScope.propsDestructured }
        : {}),
      propBindings: parentScope.propBindings,
      ...(parentScope.contextVars ? { contextVars: parentScope.contextVars } : {}),
      ...(parentScope.destructuredContexts
        ? { destructuredContexts: parentScope.destructuredContexts }
        : {}),
      localReactive: parentScope.localReactive,
      localSetters: parentScope.localSetters,
      localLists: parentScope.localLists,
      localResources: parentScope.localResources,
      localStatics: parentScope.localStatics,
      loopItem: {
        itemName: loop.itemName,
        ...(loop.indexName ? { indexName: loop.indexName } : {}),
        fields: fieldMap,
      },
    };

    const branchIdMap = new Map<string, string>();
    function remapGuard(g?: HostGuardIR): HostGuardIR | undefined {
      if (!g) return undefined;
      return {
        branchId: branchIdMap.get(g.branchId) ?? g.branchId,
        state: g.state,
      };
    }

    const order = loop.templateOrder ?? [
      ...(loop.branches ?? []).map((_, index) => ({ kind: "if" as const, index })),
      ...loop.hosts.map((_, index) => ({ kind: "host" as const, index })),
      ...(loop.children ?? []).map((_, index) => ({ kind: "child" as const, index })),
      ...(loop.loops ?? []).map((_, index) => ({ kind: "for" as const, index })),
    ];

    let curSeg = childSeg;
    for (const item of order) {
      if (item.kind === "if") {
        const br = loop.branches![item.index];
        const globalBranchId = br.id;
        branchIdMap.set(br.id, globalBranchId);

        const sysRes = rewriteInScope(br.testExpr, "expr", loopScope, {
          mode: "system",
          rowVar: "__r",
          idVar: "__id",
          nextPolicy: "readonly",
          nextPolicyContext: "template condition",
        });
        for (const d of sysRes.deps) tables[d.tableIdx].subscribed.add(d.colName);

        const parentGuard = remapGuard(br.parentGuard);
        const fbr: FlattenedBranch = {
          id: globalBranchId,
          tableIdx: childTable.index,
          segmentIdx: curSeg.index,
          testSysExpr: sysRes.code,
          testMountExpr: sysRes.code,
          deps: sysRes.deps,
          hasAlternate: br.hasAlternate,
          ...(parentGuard ? { parentGuard } : {}),
        };
        childTable.branches.push(fbr);
        curSeg.branchIds.push(globalBranchId);
      } else if (item.kind === "host") {
        const h = loop.hosts[item.index];
        const hGuard = remapGuard(h.guard);
        const props: FlattenedHostProp[] = [];
        for (const p of h.props) {
          const isEvent = Boolean(p.isEvent);
          const sysRes = rewriteInScope(p.expr, "expr", loopScope, {
            mode: "system",
            rowVar: "__r",
            idVar: "__id",
            nextPolicy: isEvent ? "callback" : "readonly",
            nextPolicyContext: isEvent ? "event handler" : "template binding",
            branchGuard: hGuard,
          });
          if (!isEvent) {
            for (const d of sysRes.deps) {
              tables[d.tableIdx].subscribed.add(d.colName);
            }
          }
          props.push({
            propName: p.propName,
            isEvent,
            sysCode: sysRes.code,
            mountCode: sysRes.code,
            deps: isEvent ? [] : sysRes.deps,
          });
        }
        const fh: FlattenedHost = {
          colName: h.id,
          ...(h.tag ? { tag: h.tag } : {}),
          ...(h.parentHostId ? { parentHostCol: h.parentHostId } : {}),
          tableIdx: childTable.index,
          segmentIdx: curSeg.index,
          guard: hGuard,
          props,
        };
        childTable.hosts.push(fh);
        curSeg.hosts.push(fh);
      } else if (item.kind === "child") {
        const ch = loop.children![item.index];
        const childComp = compMap.get(ch.componentName);
        if (!childComp) {
          throw new Error(
            `[Levia] Unknown component <${ch.componentName}> inside <List>.`,
          );
        }
        const chGuard = remapGuard(ch.guard);
        const childPrefix = `c${uidCounter++}_`;
        const childBindings = new Map<string, PropBinding>();
        const childInitInsertAt = getInitBucket(curSeg, chGuard).length;
        for (const p of ch.props) {
          const pType = childComp.propTypes?.[p.propName];
          const expectedKind = pType?.kind ?? "plain";
          childBindings.set(
            p.propName,
            resolveChildPropBinding(
              p.propName,
              p.expr,
              expectedKind,
              pType?.scalarType,
              Boolean(p.isEvent),
              loopScope,
              childComp.name,
              parentCallGraph,
              parentReactiveNames,
              parentListNames,
              {
                table: childTable,
                seg: curSeg,
                guard: chGuard,
                childPrefix,
                insertAt: childInitInsertAt,
              },
            ),
          );
        }
        const childContexts = resolveProviderChain(
          ch.providerId,
          loop.providers,
          activeContexts,
          loopScope,
          parentCallGraph,
          parentReactiveNames,
          parentListNames,
          {
            table: childTable,
            seg: curSeg,
            guard: chGuard,
            childPrefix,
            insertAt: childInitInsertAt,
          },
        );
        curSeg = expandComponent(
          childComp,
          childTable,
          curSeg,
          childPrefix,
          childBindings,
          chGuard,
          ancestors,
          pendingLoopsOut,
          childContexts,
          {
            itemName: loop.itemName,
            ...(loop.indexName ? { indexName: loop.indexName } : {}),
            fields: fieldMap,
          },
          ch.parentHostId,
        );
      }
    }
  }

  // Start expansion at root component
  const rootTable = createTable({ name: rootComp.name, isLoop: false });
  const rootSeg0 = createSegment(rootTable, "0");
  const pendingLoops: PendingLoopExpansion[] = [];

  expandComponent(
    rootComp,
    rootTable,
    rootSeg0,
    "",
    new Map(),
    undefined,
    new Set(),
    pendingLoops,
    new Map(),
  );

  // Splice per-row cached setter initializations ONLY for setters that actually escaped as values
  for (let i = setterInitHooks.length - 1; i >= 0; i--) {
    const h = setterInitHooks[i];
    const setterCol = `__setter_${h.colName}`;
    if (h.table.staticCols.has(setterCol)) {
      h.bucket.splice(
        h.insertAt,
        0,
        `${h.table.archVar}.cols.${setterCol}[__r] = (__v) => typeof __v === "function" ? ${h.table.name}_update_${h.colName}(__id, __myGen, __v) : ${h.table.name}_set_${h.colName}(__id, __myGen, __v);`,
      );
    }
  }

  // Compute DOM anchor host for each <For> table and guarded <If> host
  for (const t of tables) {
    for (let i = 0; i < t.hosts.length; i++) {
      const h = t.hosts[i];
      if (!h.guard) continue;
      const nextStatic = t.hosts
        .slice(i + 1)
        .find((c) => !c.guard && c.parentHostCol === h.parentHostCol);
      if (nextStatic) h.nextSiblingHostCol = nextStatic.colName;
    }
    if (!t.isLoop || t.parentTableIdx === undefined) continue;
    const parentT = tables[t.parentTableIdx];
    const firstLoopSegIdx = t.segmentIndices[0];
    for (const pSegIdx of parentT.segmentIndices) {
      if (pSegIdx <= firstLoopSegIdx) continue;
      const pSeg = segments[pSegIdx];
      const anchor = pSeg.hosts.find(
        (h) => !h.guard && h.parentHostCol === t.parentHostCol,
      );
      if (anchor) {
        t.anchorHostCol = anchor.colName;
        break;
      }
    }
  }

  return { rootComp, rootTable, tables, segments };
}
