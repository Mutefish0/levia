import {
  hasTopLevelReturn,
  parseSnippetWithOxc,
  rewriteTopLevelReturnsToBreakAst,
} from "../ast.js";
import {
  b,
  cloneAst,
  parseJsExpr,
  printExpr,
  type AstNode,
} from "../ast-builder.js";
import type { HostGuardIR } from "../ir.js";
import {
  rewriteScopeAware,
  type NextPolicy,
  type WriteContext,
} from "../rewrite.js";
import {
  branchGenCol,
  coerceExpr,
  formatColRead,
  makeAncestorIdExpr as planMakeAncestorIdExpr,
  makeRowAccessExpr as planMakeRowAccessExpr,
  makeRowIndexExpr as planMakeRowIndexExpr,
  type ColumnRef,
  type PropBinding,
  type RecordRef,
  type TableSpec,
} from "../plan.js";
import type { FlattenContext, InstanceScope } from "./context.js";

export function rewriteInScope(
  ctx: FlattenContext,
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
    /** Pre-parsed loc-attached AST node from parse.ts (avoids string re-parsing) */
    sourceAst?: AstNode;
    /** Emit local `const` bindings for reactive reads for DevTools hover inspection */
    debugLocals?: boolean;
  },
): {
  ast: AstNode;
  stmts: AstNode[];
  code: string;
  deps: ColumnRef[];
  usesId: boolean;
  selfColReads: Set<string>;
  inlineStagedWords: Set<number>;
  usesDirty: boolean;
} {
  const { tables } = ctx;
  const selfColReads = new Set<string>();
  const inlineStagedWords = new Set<number>();
  let usesDirty = false;
  const makeAncestorIdExpr = (
    targetTableIdx: number,
    fromTableIdx: number,
    rowVar: string,
    idVar: string,
    nested: boolean,
  ) =>
    planMakeAncestorIdExpr(
      tables,
      targetTableIdx,
      fromTableIdx,
      rowVar,
      idVar,
      nested,
    );
  const makeRowAccessExpr = (
    targetTableIdx: number,
    fromTableIdx: number,
    colName: string,
    rowVar: string,
    idVar: string,
    nested: boolean,
  ) => {
    if (targetTableIdx === scope.table.index) {
      selfColReads.add(colName);
    }
    return planMakeRowAccessExpr(
      tables,
      targetTableIdx,
      fromTableIdx,
      colName,
      rowVar,
      idVar,
      nested,
    );
  };
  const parsed = opts.sourceAst
    ? {
        ast: cloneAst(opts.sourceAst),
        text: source,
        unwrap: (code: string) => {
          const t = code.trim();
          return kind === "body" && t.startsWith("{") && t.endsWith("}")
            ? t.slice(1, -1).trim()
            : t;
        },
      }
    : parseSnippetWithOxc(source, kind);
  const { ast, text, unwrap } = parsed;
  const depsMap = new Map<string, ColumnRef>();
  let usesId = false;

  // Determine debugLocals injection target & depth when enabled
  type DebugInjectKind = "body" | "iife" | "fnBody" | "fnExpr" | "wrapExpr";
  let debugInjectKind: DebugInjectKind | null = null;
  let debugTargetDepth = -1;
  if (opts.debugLocals) {
    if (kind === "body") {
      debugInjectKind = "body";
      debugTargetDepth = 0;
    } else if (
      ast?.type === "CallExpression" &&
      (ast.arguments?.length ?? 0) === 0 &&
      ast.callee?.type === "ArrowFunctionExpression" &&
      ast.callee.body?.type === "BlockStatement"
    ) {
      debugInjectKind = "iife";
      debugTargetDepth = 1;
    } else if (
      (ast?.type === "ArrowFunctionExpression" ||
        ast?.type === "FunctionExpression") &&
      ast.body?.type === "BlockStatement"
    ) {
      debugInjectKind = "fnBody";
      debugTargetDepth = 1;
    } else if (ast?.type === "ArrowFunctionExpression") {
      debugInjectKind = "fnExpr";
      debugTargetDepth = 1;
    } else {
      debugInjectKind = "wrapExpr";
      debugTargetDepth = 0;
    }
  }
  const debugBindings = new Map<string, string>();
  const debugRecordFields = new Map<string, Map<string, string>>();

  const reactiveVars = new Set<string>([
    ...scope.localReactive.keys(),
    ...scope.localRecords.keys(),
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
  const recordVars = new Set<string>([...scope.localRecords.keys()]);
  const setterVars = new Map<string, string>();
  const setterRefMap = new Map<string, ColumnRef>();
  const recordSetterRefMap = new Map<
    string,
    { recRef: RecordRef; localRecName?: string }
  >();
  for (const [setterName, stateName] of scope.localSetters) {
    const ref = scope.localReactive.get(stateName);
    if (ref && ref.kind === "atomic") {
      setterVars.set(setterName, stateName);
      setterRefMap.set(stateName, ref);
    }
  }
  for (const [setterName, recName] of scope.localRecordSetters) {
    const recRef = scope.localRecords.get(recName);
    if (recRef) {
      const key = `__rec_setter_${recName}`;
      setterVars.set(setterName, key);
      recordSetterRefMap.set(key, { recRef, localRecName: recName });
    }
  }
  if (scope.propsDestructured) {
    for (const [localName, propKey] of Object.entries(scope.propsDestructured)) {
      const b = scope.propBindings.get(propKey);
      if ((b?.kind === "reactive" && b.recordRef) || b?.degradedRecordFields) {
        recordVars.add(localName);
      }
      if (b?.kind === "setter" && b.colRef) {
        const key = `__setter_prop_${localName}`;
        setterVars.set(localName, key);
        setterRefMap.set(key, b.colRef);
        reactiveVars.delete(localName);
      } else if (b?.kind === "setter" && b.recordRef) {
        const key = `__rec_setter_prop_${localName}`;
        setterVars.set(localName, key);
        recordSetterRefMap.set(key, { recRef: b.recordRef });
        reactiveVars.delete(localName);
      }
    }
  }
  if (scope.destructuredContexts) {
    for (const [localName, b] of scope.destructuredContexts) {
      if ((b.kind === "reactive" && b.recordRef) || b.degradedRecordFields) {
        recordVars.add(localName);
      }
      if (b.kind === "setter" && b.colRef) {
        const key = `__setter_ctx_${localName}`;
        setterVars.set(localName, key);
        setterRefMap.set(key, b.colRef);
        reactiveVars.delete(localName);
      } else if (b.kind === "setter" && b.recordRef) {
        const key = `__rec_setter_ctx_${localName}`;
        setterVars.set(localName, key);
        recordSetterRefMap.set(key, { recRef: b.recordRef });
        reactiveVars.delete(localName);
      }
    }
  }
  if (opts.shadowNames) {
    for (const s of opts.shadowNames) {
      reactiveVars.delete(s);
      recordVars.delete(s);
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

  function emitRecordSetterValueForRef(
    recRef: RecordRef,
    nested: boolean,
  ): string {
    const targetTable = tables[recRef.tableIdx];
    const setterCol = `__setter_${recRef.recColName}`;
    targetTable.staticCols.add(setterCol);
    if (nested) usesId = true;
    return makeRowAccessExpr(
      recRef.tableIdx,
      scope.table.index,
      setterCol,
      opts.rowVar,
      opts.idVar,
      nested,
    );
  }

  function emitRecordFieldRead(
    recRef: RecordRef,
    fieldName: string,
    nested: boolean,
    label: string,
  ): string {
    const f = recRef.fields.find((x) => x.fieldName === fieldName);
    if (!f) {
      throw new Error(
        `[Levia] Unknown field "${fieldName}" on reactive record "${label}".`,
      );
    }
    recordDep(f.colRef);
    if (nested) usesId = true;
    const acc = makeRowAccessExpr(
      f.colRef.tableIdx,
      scope.table.index,
      f.colRef.colName,
      opts.rowVar,
      opts.idVar,
      nested,
    );
    return formatColRead(acc, f.colRef.type);
  }

  function emitRecordEscapeRead(recRef: RecordRef, nested: boolean): string {
    const targetTable = tables[recRef.tableIdx];
    targetTable.staticCols.add(`__rec_${recRef.recColName}`);
    targetTable.escapedRecords.add(recRef.recColName);
    for (const f of recRef.fields) {
      recordDep(f.colRef);
    }
    if (nested) usesId = true;
    const rowExpr = planMakeRowIndexExpr(
      tables,
      recRef.tableIdx,
      scope.table.index,
      opts.rowVar,
      opts.idVar,
      nested,
    );
    return `${targetTable.name}_read_${recRef.recColName}(${rowExpr})`;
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
    if (binding.kind === "reactive" && binding.recordRef) {
      return emitRecordEscapeRead(binding.recordRef, nested);
    }
    if (binding.kind === "setter" && binding.colRef) {
      return emitSetterValueForRef(binding.colRef, nested);
    }
    if (binding.kind === "setter" && binding.recordRef) {
      return emitRecordSetterValueForRef(binding.recordRef, nested);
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

  function emitRead(name: string, nested: boolean, fnDepth = 0): string {
    const raw = emitReadRaw(name, nested);
    if (
      debugInjectKind !== null &&
      fnDepth === debugTargetDepth &&
      raw !== name &&
      !name.startsWith("__") &&
      !scope.localStatics.has(name) &&
      !scope.localLists.has(name) &&
      !scope.localResources.has(name) &&
      name !== scope.propsParam
    ) {
      if (debugRecordFields.has(name)) {
        debugRecordFields.delete(name);
      }
      if (!debugBindings.has(name)) {
        debugBindings.set(name, raw);
      }
      return name;
    }
    return raw;
  }

  function emitReadRaw(name: string, nested: boolean): string {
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
    const recRef = scope.localRecords.get(name);
    if (recRef) {
      return emitRecordEscapeRead(recRef, nested);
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
        usesDirty = true;
        if (ref.tableIdx === scope.table.index) {
          inlineStagedWords.add(aMeta.wordIdx);
        }
        const markExpr =
          ref.tableIdx === scope.table.index
            ? targetTable.isLoop
              ? `__sm${aMeta.wordIdx} |= ${aMeta.bitMask}, ${targetTable.name}_stagedSel.mark(${opts.rowVar}, __count)`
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
        usesDirty = true;
        if (ref.tableIdx === scope.table.index) {
          inlineStagedWords.add(aMeta.wordIdx);
        }
        const markExpr =
          ref.tableIdx === scope.table.index
            ? targetTable.isLoop
              ? `__sm${aMeta.wordIdx} |= ${aMeta.bitMask}, ${targetTable.name}_stagedSel.mark(${opts.rowVar}, __count)`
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
      if (b?.kind === "setter" && b.recordRef) {
        const key = `__rec_setter_mprop_${propName}`;
        recordSetterRefMap.set(key, { recRef: b.recordRef });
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
      if (b?.kind === "setter" && b.recordRef) {
        const key = `__rec_setter_mctx_${objName}_${propName}`;
        recordSetterRefMap.set(key, { recRef: b.recordRef });
        return key;
      }
    }
    return undefined;
  }

  function emitSetterValue(key: string, nested: boolean): string {
    const recEntry = recordSetterRefMap.get(key);
    if (recEntry) {
      return emitRecordSetterValueForRef(recEntry.recRef, nested);
    }
    const ref = setterRefMap.get(key) ?? scope.localReactive.get(key);
    if (!ref || ref.kind !== "atomic") {
      throw new Error(`[Levia] Unknown state setter "${key}".`);
    }
    return emitSetterValueForRef(ref, nested);
  }

  function emitPipelineFieldWrites(
    targetTable: TableSpec,
    entries: Array<{ colRef: ColumnRef; rhsCode: string }>,
  ): string {
    if (entries.length === 0) return "void 0";
    const wordMasks = new Map<number, number>();
    for (const e of entries) {
      const aMeta = targetTable.atomics.get(e.colRef.colName)!;
      wordMasks.set(
        aMeta.wordIdx,
        (wordMasks.get(aMeta.wordIdx) ?? 0) | aMeta.bitMask,
      );
    }
    const markParts: string[] = [];
    if (opts.mode === "system") {
      usesDirty = true;
      for (const [wIdx, mask] of wordMasks) {
        if (targetTable.index === scope.table.index) {
          inlineStagedWords.add(wIdx);
        }
        markParts.push(
          targetTable.index === scope.table.index
            ? `__sm${wIdx} |= ${mask}`
            : `${targetTable.name}_stagedColMask${wIdx} |= ${mask}`,
        );
      }
      if (targetTable.isLoop) {
        markParts.push(
          targetTable.index === scope.table.index
            ? `${targetTable.name}_stagedSel.mark(${opts.rowVar}, __count)`
            : `${targetTable.name}_stagedSel.markAll()`,
        );
      }
      markParts.push("__dirty = true");
    } else {
      for (const [wIdx, mask] of wordMasks) {
        markParts.push(`${targetTable.name}_stagedColMask${wIdx} |= ${mask}`);
      }
      if (targetTable.isLoop) {
        markParts.push(
          `${targetTable.name}_stagedSel.mark(${opts.rowVar}, ${targetTable.archVar}.count)`,
        );
      }
      markParts.push("scheduleFlush()");
    }

    if (entries.length === 1) {
      const e = entries[0];
      const nextAcc = makeRowAccessExpr(
        e.colRef.tableIdx,
        scope.table.index,
        `${e.colRef.colName}__next`,
        opts.rowVar,
        opts.idVar,
        false,
      );
      return `(${nextAcc} = ${coerceExpr(e.colRef.type, e.rhsCode)}, ${markParts.join(", ")})`;
    }
    const params = entries.map((_, i) => `__f${i}`).join(", ");
    const assigns = entries
      .map((e, i) => {
        const nextAcc = makeRowAccessExpr(
          e.colRef.tableIdx,
          scope.table.index,
          `${e.colRef.colName}__next`,
          opts.rowVar,
          opts.idVar,
          false,
        );
        return `${nextAcc} = ${coerceExpr(e.colRef.type, `__f${i}`)}`;
      })
      .join(", ");
    const args = entries.map((e) => e.rhsCode).join(", ");
    return `((${params}) => (${assigns}, ${markParts.join(", ")}))(${args})`;
  }

  function emitRecordSetterCall(
    setterKey: string,
    setterLabel: string,
    argNode: any,
    writeCtx: WriteContext,
    helpers: {
      rewriteExpr: (
        node: any,
        extraOverrides?: {
          shadowParam?: string;
          resolveParamField?: (fieldName: string) => string | undefined;
        },
      ) => { code: string; paramEscaped: boolean };
    },
  ): string | undefined {
    const recEntry = recordSetterRefMap.get(setterKey);
    if (!recEntry) return undefined;
    const { recRef, localRecName } = recEntry;
    const targetTable = tables[recRef.tableIdx];
    const fieldMap = new Map(recRef.fields.map((f) => [f.fieldName, f.colRef]));

    // Helper: analyze an ObjectExpression for zero-alloc lowering
    function analyzeObjectLiteral(
      objNode: any,
      allowedSpreadIdent: string | undefined,
    ): {
      hasSpread: boolean;
      props: Map<string, any>;
    } | null {
      if (objNode?.type !== "ObjectExpression") return null;
      const props = new Map<string, any>();
      let hasSpread = false;
      const list: any[] = objNode.properties ?? [];
      for (let i = 0; i < list.length; i++) {
        const p = list[i];
        if (p.type === "SpreadElement") {
          if (
            i !== 0 ||
            !allowedSpreadIdent ||
            p.argument?.type !== "Identifier" ||
            p.argument.name !== allowedSpreadIdent
          ) {
            return null;
          }
          hasSpread = true;
          continue;
        }
        if (p.type !== "Property" || p.computed || p.key?.type !== "Identifier") {
          return null;
        }
        const key: string = p.key.name;
        if (!fieldMap.has(key)) {
          throw new Error(
            `[Levia] Unknown field "${key}" in "${setterLabel}()".`,
          );
        }
        props.set(key, p.value);
      }
      if (!hasSpread) {
        const missing = recRef.fields
          .map((f) => f.fieldName)
          .filter((k) => !props.has(k));
        if (missing.length > 0) {
          throw new Error(
            `[Levia] Record state setter "${setterLabel}()" requires all fields (missing: ${missing.join(", ")}); partial updates are not supported.`,
          );
        }
      }
      return { hasSpread, props };
    }

    // Case 1: Object literal setPos({ x: 1, y: 2, name: "a" }) or setPos({ ...pos, x: 1 })
    if (argNode?.type === "ObjectExpression") {
      const info = analyzeObjectLiteral(argNode, localRecName);
      if (info) {
        const entries: Array<{ colRef: ColumnRef; rhsCode: string }> = [];
        for (const f of recRef.fields) {
          const valNode = info.props.get(f.fieldName);
          if (valNode) {
            entries.push({
              colRef: f.colRef,
              rhsCode: helpers.rewriteExpr(valNode).code,
            });
          } else {
            // Spread of committed snapshot `...pos`: preserve React snapshot semantics
            const currAcc = makeRowAccessExpr(
              f.colRef.tableIdx,
              scope.table.index,
              f.colRef.colName,
              opts.rowVar,
              opts.idVar,
              writeCtx === "external",
            );
            if (writeCtx === "external") usesId = true;
            entries.push({
              colRef: f.colRef,
              rhsCode: formatColRead(currAcc, f.colRef.type),
            });
          }
        }
        if (writeCtx === "pipeline") {
          return emitPipelineFieldWrites(targetTable, entries);
        }
        return emitCheckedExternalCall(
          targetTable,
          `${targetTable.name}_set_rec_args_${recRef.recColName}`,
          entries.map((e) => e.rhsCode).join(", "),
        );
      }
    }

    // Case 2: Functional updater setPos((prev) => ({ ...prev, x: prev.x + 1 }))
    if (
      argNode?.type === "ArrowFunctionExpression" ||
      argNode?.type === "FunctionExpression"
    ) {
      const params: any[] = argNode.params ?? [];
      let returnedObj: any = null;
      if (params.length === 1 && params[0]?.type === "Identifier") {
        let body = argNode.body;
        while (body?.type === "ParenthesizedExpression") body = body.expression;
        if (body?.type === "ObjectExpression") {
          returnedObj = body;
        } else if (
          body?.type === "BlockStatement" &&
          body.body?.length === 1 &&
          body.body[0]?.type === "ReturnStatement"
        ) {
          let retArg = body.body[0].argument;
          while (retArg?.type === "ParenthesizedExpression") {
            retArg = retArg.expression;
          }
          if (retArg?.type === "ObjectExpression") returnedObj = retArg;
        }
      }

      if (returnedObj) {
        const paramName: string = params[0].name;
        const info = analyzeObjectLiteral(returnedObj, paramName);
        if (info) {
          const targetFields = info.hasSpread
            ? recRef.fields.filter((f) => info.props.has(f.fieldName))
            : recRef.fields;

          if (writeCtx === "pipeline") {
            let escaped = false;
            const entries: Array<{ colRef: ColumnRef; rhsCode: string }> = [];
            for (const f of targetFields) {
              const valNode = info.props.get(f.fieldName)!;
              const rw = helpers.rewriteExpr(valNode, {
                shadowParam: paramName,
                resolveParamField: (k) => {
                  const fCol = fieldMap.get(k);
                  if (!fCol) return undefined;
                  const nextAcc = makeRowAccessExpr(
                    fCol.tableIdx,
                    scope.table.index,
                    `${fCol.colName}__next`,
                    opts.rowVar,
                    opts.idVar,
                    false,
                  );
                  return formatColRead(nextAcc, fCol.type);
                },
              });
              if (rw.paramEscaped) {
                escaped = true;
                break;
              }
              entries.push({ colRef: f.colRef, rhsCode: rw.code });
            }
            if (!escaped) {
              return emitPipelineFieldWrites(targetTable, entries);
            }
          } else if (info.hasSpread && targetFields.length === 1) {
            // Single-field external functional spread: setPos((prev) => ({ ...prev, x: prev.x + 1 }))
            // If RHS only reads prev.<sameField> (or no prev fields), lower directly to scalar _update_ / _set_!
            const onlyField = targetFields[0];
            const valNode = info.props.get(onlyField.fieldName)!;
            let readOtherPrevField = false;
            let readSelfPrevField = false;
            const rw = helpers.rewriteExpr(valNode, {
              shadowParam: paramName,
              resolveParamField: (k) => {
                if (k === onlyField.fieldName) {
                  readSelfPrevField = true;
                  return "__staged";
                }
                readOtherPrevField = true;
                return undefined;
              },
            });
            if (!rw.paramEscaped && !readOtherPrevField) {
              if (readSelfPrevField) {
                return emitCheckedExternalCall(
                  targetTable,
                  `${targetTable.name}_update_${onlyField.colRef.colName}`,
                  `(__staged) => (${rw.code})`,
                );
              }
              return emitCheckedExternalCall(
                targetTable,
                `${targetTable.name}_set_${onlyField.colRef.colName}`,
                rw.code,
              );
            }
          }
        }
      }

      // General functional updater fallback
      const fnCode = helpers.rewriteExpr(argNode).code;
      if (writeCtx === "pipeline") {
        const stagedProps = recRef.fields
          .map((f) => {
            const nextAcc = makeRowAccessExpr(
              f.colRef.tableIdx,
              scope.table.index,
              `${f.colRef.colName}__next`,
              opts.rowVar,
              opts.idVar,
              false,
            );
            return `${f.fieldName}: ${formatColRead(nextAcc, f.colRef.type)}`;
          })
          .join(", ");
        const writeAll = emitPipelineFieldWrites(
          targetTable,
          recRef.fields.map((f) => ({
            colRef: f.colRef,
            rhsCode: `__next.${f.fieldName}`,
          })),
        );
        return `((__next) => (${writeAll}))((${fnCode})({ ${stagedProps} }))`;
      }
      return emitCheckedExternalCall(
        targetTable,
        `${targetTable.name}_update_rec_${recRef.recColName}`,
        fnCode,
      );
    }

    // Case 3: General object expression setPos(nextObj)
    const objCode = helpers.rewriteExpr(argNode).code;
    if (writeCtx === "pipeline") {
      const writeAll = emitPipelineFieldWrites(
        targetTable,
        recRef.fields.map((f) => ({
          colRef: f.colRef,
          rhsCode: `__next.${f.fieldName}`,
        })),
      );
      return `((__next) => (${writeAll}))(${objCode})`;
    }
    return emitCheckedExternalCall(
      targetTable,
      `${targetTable.name}_set_rec_${recRef.recColName}`,
      objCode,
    );
  }

  const recordPropKeys = new Set<string>();
  for (const [k, b] of scope.propBindings) {
    if ((b.kind === "reactive" && b.recordRef) || b.degradedRecordFields) {
      recordPropKeys.add(k);
    }
  }

  const res = rewriteScopeAware(ast, text, {
    reactiveVars,
    recordVars,
    recordPropKeys,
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
    emitRecordSetterCall,
    emitSetterValue,
    emitNestedField(objName, midProp, leafProp, nested) {
      if (scope.propsParam && objName === scope.propsParam) {
        const binding = scope.propBindings.get(midProp);
        if (binding?.kind === "reactive" && binding.recordRef) {
          return emitRecordFieldRead(
            binding.recordRef,
            leafProp,
            nested,
            `${objName}.${midProp}`,
          );
        }
        if (binding?.degradedRecordFields) {
          const f = binding.degradedRecordFields.get(leafProp);
          if (f) return opts.mode === "mount" ? f.mountExpr : f.sysExpr;
        }
      }
      const ctxMap = scope.contextVars?.get(objName);
      if (ctxMap) {
        const binding = ctxMap.get(midProp);
        if (binding?.kind === "reactive" && binding.recordRef) {
          return emitRecordFieldRead(
            binding.recordRef,
            leafProp,
            nested,
            `${objName}.${midProp}`,
          );
        }
        if (binding?.degradedRecordFields) {
          const f = binding.degradedRecordFields.get(leafProp);
          if (f) return opts.mode === "mount" ? f.mountExpr : f.sysExpr;
        }
      }
      return undefined;
    },
    emitField(objName, propKey, nested, fnDepth = 0) {
      const maybeDebugRecord = (fieldExpr: string | undefined): string | undefined => {
        if (
          fieldExpr &&
          debugInjectKind !== null &&
          fnDepth === debugTargetDepth &&
          !objName.startsWith("__") &&
          !debugBindings.has(objName)
        ) {
          let fieldsMap = debugRecordFields.get(objName);
          if (!fieldsMap) {
            fieldsMap = new Map();
            debugRecordFields.set(objName, fieldsMap);
          }
          if (!fieldsMap.has(propKey)) {
            fieldsMap.set(propKey, fieldExpr);
          }
          return `${objName}.${propKey}`;
        }
        return fieldExpr;
      };

      // Local 1-level record state field access: pos.x (direct column read, zero escaping)
      const localRec = scope.localRecords.get(objName);
      if (localRec) {
        return maybeDebugRecord(emitRecordFieldRead(localRec, propKey, nested, objName));
      }

      // Destructured Reactive<Record> prop field access: pos.x
      const destPropKey = scope.propsDestructured?.[objName];
      if (destPropKey !== undefined) {
        const binding = scope.propBindings.get(destPropKey);
        if (binding?.kind === "reactive" && binding.recordRef) {
          return maybeDebugRecord(emitRecordFieldRead(binding.recordRef, propKey, nested, objName));
        }
        if (binding?.degradedRecordFields) {
          const f = binding.degradedRecordFields.get(propKey);
          if (f) return maybeDebugRecord(opts.mode === "mount" ? f.mountExpr : f.sysExpr);
        }
      }

      // Destructured Context Reactive<Record> field access: pos.x
      const destCtxBinding = scope.destructuredContexts?.get(objName);
      if (destCtxBinding?.kind === "reactive" && destCtxBinding.recordRef) {
        return maybeDebugRecord(emitRecordFieldRead(destCtxBinding.recordRef, propKey, nested, objName));
      }
      if (destCtxBinding?.degradedRecordFields) {
        const f = destCtxBinding.degradedRecordFields.get(propKey);
        if (f) return maybeDebugRecord(opts.mode === "mount" ? f.mountExpr : f.sysExpr);
      }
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

  let outAst: AstNode = res.ast;
  const debugDecls: AstNode[] = [];
  if (debugInjectKind !== null) {
    for (const [varName, expr] of debugBindings) {
      debugDecls.push(b.varDecl("const", varName, parseJsExpr(expr)));
    }
    for (const [recName, fieldsMap] of debugRecordFields) {
      if (debugBindings.has(recName)) continue;
      debugDecls.push(
        b.varDecl(
          "const",
          recName,
          b.obj(
            [...fieldsMap.entries()].map(([k, expr]) => [k, parseJsExpr(expr)]),
          ),
        ),
      );
    }
  }
  if (debugDecls.length > 0) {
    if (debugInjectKind === "body" && outAst.type === "BlockStatement") {
      outAst.body.unshift(...debugDecls);
    } else if (
      debugInjectKind === "iife" &&
      outAst.type === "CallExpression" &&
      outAst.callee?.body?.type === "BlockStatement"
    ) {
      outAst.callee.body.body.unshift(...debugDecls);
    } else if (
      debugInjectKind === "fnBody" &&
      outAst.body?.type === "BlockStatement"
    ) {
      outAst.body.body.unshift(...debugDecls);
    } else if (
      debugInjectKind === "fnExpr" &&
      outAst.type === "ArrowFunctionExpression" &&
      outAst.body?.type !== "BlockStatement"
    ) {
      const bodyLoc = outAst.body?.loc;
      const retStmt: AstNode = {
        type: "ReturnStatement",
        argument: outAst.body,
        ...(bodyLoc ? { loc: bodyLoc } : {}),
      };
      outAst.body = b.block([...debugDecls, retStmt]);
      outAst.expression = false;
    } else if (debugInjectKind === "wrapExpr") {
      const exprLoc = outAst.loc;
      const retStmt: AstNode = {
        type: "ReturnStatement",
        argument: outAst,
        ...(exprLoc ? { loc: exprLoc } : {}),
      };
      outAst = b.call(b.arrow([], [...debugDecls, retStmt]), [], exprLoc);
    }
  }

  let code = unwrap(debugDecls.length > 0 ? printExpr(outAst) : res.code);
  const hasExternalWrite = [...res.writes.values()].some((s) =>
    s.has("external"),
  );
  const shouldWrapReturn = opts.wrapEarlyReturn ?? opts.mode === "system";
  if (shouldWrapReturn && kind === "body" && hasTopLevelReturn(outAst)) {
    outAst = rewriteTopLevelReturnsToBreakAst(outAst);
    code = printExpr(outAst);
  }
  let stmts: AstNode[] =
    kind === "body"
      ? outAst.type === "BlockStatement"
        ? outAst.body
        : [outAst]
      : [b.exprStmt(outAst, outAst.loc)];
  if (opts.mode === "system" && kind === "body") {
    if (hasExternalWrite) {
      usesId = true;
      stmts = [
        b.varDecl(
          "const",
          "__myGen",
          b.idx(b.memberChain(scope.table.archVar, "gen"), opts.idVar),
        ),
        ...stmts,
      ];
      code = `const __myGen = ${scope.table.archVar}.gen[${opts.idVar}]; ${code}`;
    }
  }

  return {
    ast: outAst,
    stmts,
    code,
    deps: [...depsMap.values()],
    usesId,
    selfColReads,
    inlineStagedWords,
    usesDirty,
  };
}
