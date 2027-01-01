import type { AtomicType } from "levia-js";
import {
  extractMemberAccess,
  findMemberCall,
  isAtomicExpression,
  parseSnippetWithOxc,
} from "../ast.js";
import { b, cloneAst, parseJsStmts } from "../ast-builder.js";
import type {
  ContextProviderIR,
  HostGuardIR,
  RecordFieldIR,
} from "../ir.js";
import { buildCallGraph, traceCallChain } from "../call-graph.js";
import {
  coerceExprAst,
  formatColRead,
  makeRowAccessExpr as planMakeRowAccessExpr,
  type ColumnRef,
  type FlattenedHookStep,
  type PropBinding,
  type RecordRef,
  type SystemSegment,
  type TableSpec,
} from "../plan.js";
import {
  getInitBucket,
  type FlattenContext,
  type InstanceScope,
} from "./context.js";
import { rewriteInScope } from "./rewrite-scope.js";

function assertRecordFieldsMatch(
  propName: string,
  childCompName: string,
  expectedFields: readonly RecordFieldIR[],
  actual: RecordRef,
): void {
  const actualMap = new Map(actual.fields.map((f) => [f.fieldName, f.colRef.type]));
  if (actual.fields.length !== expectedFields.length) {
    throw new Error(
      `[Levia] Reactive record prop "${propName}" on <${childCompName}> has mismatched fields (expected { ${expectedFields.map((f) => `${f.name}: ${f.type}`).join(", ")} }, got { ${actual.fields.map((f) => `${f.fieldName}: ${f.colRef.type}`).join(", ")} }).`,
    );
  }
  for (const ef of expectedFields) {
    const actualType = actualMap.get(ef.name);
    if (actualType !== ef.type) {
      throw new Error(
        `[Levia] Reactive record prop "${propName}" on <${childCompName}> expects field "${ef.name}: ${ef.type}", but received ${actualType ?? "missing"}.`,
      );
    }
  }
}


export function resolveChildPropBinding(
  ctx: FlattenContext,
  propName: string,
  propExpr: string,
  expectedKind: "reactive" | "plain",
  expectedScalarType: AtomicType | undefined,
  expectedRecordFields: readonly RecordFieldIR[] | undefined,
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
  const { tables } = ctx;
  const makeRowAccessExpr = (
    targetTableIdx: number,
    fromTableIdx: number,
    colName: string,
    rowVar: string,
    idVar: string,
    nested: boolean,
  ) =>
    planMakeRowAccessExpr(
      tables,
      targetTableIdx,
      fromTableIdx,
      colName,
      rowVar,
      idVar,
      nested,
    );
  const trimmed = propExpr.trim();

  // Check Reactive<T> prop contract (Design 5.2: direct reactive column reference only, exact bit-width match)
  if (expectedKind === "reactive") {
    if (expectedRecordFields) {
      // Record Reactive<RecordType> prop
      const directRec = parentScope.localRecords.get(trimmed);
      if (directRec) {
        assertRecordFieldsMatch(propName, childCompName, expectedRecordFields, directRec);
        return {
          kind: "reactive",
          recordRef: directRec,
          parentExpr: trimmed,
          parentMountExpr: trimmed,
        };
      }
      if (
        parentScope.propsParam &&
        trimmed.startsWith(`${parentScope.propsParam}.`)
      ) {
        const key = trimmed.slice(parentScope.propsParam.length + 1);
        const gp = parentScope.propBindings.get(key);
        if (gp?.kind === "reactive" && gp.recordRef) {
          assertRecordFieldsMatch(propName, childCompName, expectedRecordFields, gp.recordRef);
          return gp;
        }
        if (gp?.degradedFromReactive && gp.degradedRecordFields) {
          return gp;
        }
      }
      const destPropKey = parentScope.propsDestructured?.[trimmed];
      if (destPropKey !== undefined) {
        const gp = parentScope.propBindings.get(destPropKey);
        if (gp?.kind === "reactive" && gp.recordRef) {
          assertRecordFieldsMatch(propName, childCompName, expectedRecordFields, gp.recordRef);
          return gp;
        }
        if (gp?.degradedFromReactive && gp.degradedRecordFields) {
          return gp;
        }
      }
      const destCtx = parentScope.destructuredContexts?.get(trimmed);
      if (destCtx?.kind === "reactive" && destCtx.recordRef) {
        assertRecordFieldsMatch(propName, childCompName, expectedRecordFields, destCtx.recordRef);
        return destCtx;
      }
      if (destCtx?.degradedFromReactive && destCtx.degradedRecordFields) {
        return destCtx;
      }
      const dotIdx = trimmed.indexOf(".");
      if (dotIdx > 0 && parentScope.contextVars) {
        const objName = trimmed.slice(0, dotIdx);
        const fieldName = trimmed.slice(dotIdx + 1);
        const ctxBinding = parentScope.contextVars.get(objName)?.get(fieldName);
        if (ctxBinding?.kind === "reactive" && ctxBinding.recordRef) {
          assertRecordFieldsMatch(propName, childCompName, expectedRecordFields, ctxBinding.recordRef);
          return ctxBinding;
        }
        if (ctxBinding?.degradedFromReactive && ctxBinding.degradedRecordFields) {
          return ctxBinding;
        }
      }
      // Record expression (e.g. `{ x: a + 1, y: b }` or `calcPos(a, b)`) -> synthesize a scoped record useMemo
      let recColName = `__prop_${frozenCtx.childPrefix}${propName}`;
      let recSuffix = 0;
      while (frozenCtx.table.records.has(recColName)) {
        recColName = `__prop_${frozenCtx.childPrefix}${propName}_${++recSuffix}`;
      }

      const depsMap = new Map<string, ColumnRef>();
      const recSelfColReads = new Set<string>();
      const recordFieldsOut: NonNullable<FlattenedHookStep["recordFields"]> = [];
      let sysCode = "";
      let sysAst: ReturnType<typeof parseSnippetWithOxc>["ast"] | undefined;
      let mountCode = "";
      let usesId = false;

      const parsedRec = parseSnippetWithOxc(trimmed, "expr");
      let objNode: any = parsedRec.ast;
      while (objNode?.type === "ParenthesizedExpression") {
        objNode = objNode.expression;
      }

      let usedLiteralFastPath = false;
      const initStmts: any[] = [];

      if (objNode?.type === "ObjectExpression") {
        const propNodes = new Map<string, any>();
        let allPlain = true;
        for (const p of objNode.properties ?? []) {
          if (
            p.type !== "Property" ||
            p.computed ||
            p.key?.type !== "Identifier"
          ) {
            allPlain = false;
            break;
          }
          propNodes.set(p.key.name, p.value);
        }
        if (allPlain && expectedRecordFields.every((ef) => propNodes.has(ef.name))) {
          usedLiteralFastPath = true;
          for (const ef of expectedRecordFields) {
            const colName = `${recColName}__${ef.name}`;
            const valNode = propNodes.get(ef.name)!;
            const rawFieldExpr = parsedRec.text.slice(valNode.start, valNode.end);
            const fSys = rewriteInScope(ctx, rawFieldExpr, "expr", parentScope, {
              mode: "system",
              rowVar: "__r",
              idVar: "__id",
              nextPolicy: "readonly",
              nextPolicyContext: "useMemo",
              debugLocals: ctx.debugLocals,
            });
            for (const d of fSys.deps) {
              depsMap.set(`${d.tableIdx}:${d.colName}`, d);
            }
            for (const c of fSys.selfColReads) recSelfColReads.add(c);
            if (fSys.usesId) usesId = true;
            recordFieldsOut.push({
              fieldName: ef.name,
              colName,
              type: ef.type,
              sysFieldExpr: fSys.code,
              sysFieldAst: fSys.ast,
            });
            const coercedAst = coerceExprAst(ef.type, cloneAst(fSys.ast));
            initStmts.push(
              b.block([
                b.varDecl("const", "__v", coercedAst),
                b.exprStmt(
                  b.assign(
                    b.idx(b.memberChain(frozenCtx.table.archVar, "cols", colName), "__r"),
                    b.id("__v"),
                  ),
                ),
                b.ifStmt(
                  b.memberChain(frozenCtx.table.archVar, "cols", `${colName}__prev`),
                  b.exprStmt(
                    b.assign(
                      b.idx(
                        b.memberChain(frozenCtx.table.archVar, "cols", `${colName}__prev`),
                        "__r",
                      ),
                      b.id("__v"),
                    ),
                  ),
                ),
              ]),
            );
          }
        }
      }

      if (!usedLiteralFastPath) {
        const sysRes = rewriteInScope(ctx, trimmed, "expr", parentScope, {
          mode: "system",
          rowVar: "__r",
          idVar: "__id",
          nextPolicy: "readonly",
          nextPolicyContext: "useMemo",
          debugLocals: ctx.debugLocals,
        });
        const mountRes = rewriteInScope(ctx, trimmed, "expr", parentScope, {
          mode: "mount",
          rowVar: "__r",
          idVar: "__id",
          nextPolicy: "readonly",
          nextPolicyContext: "useMemo",
          debugLocals: ctx.debugLocals,
        });
        sysCode = sysRes.code;
        sysAst = sysRes.ast;
        mountCode = mountRes.code;
        usesId = sysRes.usesId;
        for (const d of sysRes.deps) {
          depsMap.set(`${d.tableIdx}:${d.colName}`, d);
        }
        for (const c of sysRes.selfColReads) recSelfColReads.add(c);
        const fieldInitBlocks: any[] = [
          b.varDecl("const", "__rec", cloneAst(sysRes.ast)),
        ];
        for (const ef of expectedRecordFields) {
          const colName = `${recColName}__${ef.name}`;
          recordFieldsOut.push({
            fieldName: ef.name,
            colName,
            type: ef.type,
          });
          const coercedAst = coerceExprAst(
            ef.type,
            b.member(b.id("__rec"), ef.name),
          );
          fieldInitBlocks.push(
            b.block([
              b.varDecl("const", "__v", coercedAst),
              b.exprStmt(
                b.assign(
                  b.idx(b.memberChain(frozenCtx.table.archVar, "cols", colName), "__r"),
                  b.id("__v"),
                ),
              ),
              b.ifStmt(
                b.memberChain(frozenCtx.table.archVar, "cols", `${colName}__prev`),
                b.exprStmt(
                  b.assign(
                    b.idx(
                      b.memberChain(frozenCtx.table.archVar, "cols", `${colName}__prev`),
                      "__r",
                    ),
                    b.id("__v"),
                  ),
                ),
              ),
            ]),
          );
        }
        initStmts.push(b.block(fieldInitBlocks));
      }

      const trace = traceCallChain(
        trimmed,
        "expr",
        parentCallGraph,
        parentReactiveNames,
        parentListNames,
      );
      for (const rName of trace.reactiveReads) {
        const ref = parentScope.localReactive.get(rName);
        if (ref) {
          depsMap.set(`${ref.tableIdx}:${ref.colName}`, ref);
          continue;
        }
        const recRef = parentScope.localRecords.get(rName);
        if (recRef) {
          const hasDirectFieldDep = recRef.fields.some((f) =>
            depsMap.has(`${f.colRef.tableIdx}:${f.colRef.colName}`),
          );
          if (!hasDirectFieldDep) {
            for (const f of recRef.fields) {
              depsMap.set(`${f.colRef.tableIdx}:${f.colRef.colName}`, f.colRef);
            }
          }
        }
      }

      // Prod zero-column degradation: pure constant record literal with 0 reactive deps
      if (
        !ctx.hmr &&
        usedLiteralFastPath &&
        depsMap.size === 0 &&
        !usesId &&
        recordFieldsOut.every(
          (rf) => rf.sysFieldExpr !== undefined && !/\b__r\b/.test(rf.sysFieldExpr),
        )
      ) {
        const degradedFields = new Map<
          string,
          { sysExpr: string; mountExpr: string; type: AtomicType }
        >();
        const objParts: string[] = [];
        for (const rf of recordFieldsOut) {
          const expr = isAtomicExpression(rf.sysFieldExpr!)
            ? rf.sysFieldExpr!
            : `(${rf.sysFieldExpr!})`;
          degradedFields.set(rf.fieldName, {
            sysExpr: expr,
            mountExpr: expr,
            type: rf.type,
          });
          objParts.push(`${rf.fieldName}: ${expr}`);
        }
        const objExpr = `({ ${objParts.join(", ")} })`;
        return {
          kind: "plain",
          degradedFromReactive: true,
          degradedRecordFields: degradedFields,
          parentExpr: objExpr,
          parentMountExpr: objExpr,
        };
      }

      for (const d of depsMap.values()) {
        tables[d.tableIdx].subscribed.add(d.colName);
      }

      const fieldRefs: Array<{ fieldName: string; colRef: ColumnRef }> = [];
      const tableFields: Array<{ fieldName: string; colName: string; type: AtomicType }> = [];
      for (const rf of recordFieldsOut) {
        frozenCtx.table.memos.set(rf.colName, { colName: rf.colName, type: rf.type });
        fieldRefs.push({
          fieldName: rf.fieldName,
          colRef: {
            tableIdx: frozenCtx.table.index,
            colName: rf.colName,
            type: rf.type,
            kind: "memo",
          },
        });
        tableFields.push({
          fieldName: rf.fieldName,
          colName: rf.colName,
          type: rf.type,
        });
      }
      frozenCtx.table.records.set(recColName, {
        recColName,
        isMemo: true,
        fields: tableFields,
      });

      const hookStep: FlattenedHookStep = {
        kind: "memo",
        guard: frozenCtx.guard,
        recordFields: recordFieldsOut,
        sysCode,
        ...(sysAst ? { sysAst } : {}),
        mountCode,
        deps: [...depsMap.values()],
        usesId,
        selfColReads: recSelfColReads,
      };
      frozenCtx.seg.hookSteps.push(hookStep);

      const bucket = getInitBucket(frozenCtx.seg, frozenCtx.guard);
      bucket.splice(frozenCtx.insertAt, 0, ...initStmts);

      const recordRef: RecordRef = {
        tableIdx: frozenCtx.table.index,
        recColName,
        fields: fieldRefs,
      };
      return {
        kind: "reactive",
        recordRef,
        parentExpr: trimmed,
        parentMountExpr: trimmed,
      };
    }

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
    // Case 1b: direct record field (pos.x / destructuredPos.x / props.pos.x / ctx.pos.x) -> Reactive<Scalar>
    const parts = trimmed.split(".");
    if (parts.length === 2 || parts.length === 3) {
      let recRef: RecordRef | undefined;
      let fieldName: string | undefined;
      if (parts.length === 2) {
        const [objName, fName] = parts;
        recRef =
          parentScope.localRecords.get(objName) ??
          (parentScope.propsDestructured?.[objName] !== undefined
            ? parentScope.propBindings.get(parentScope.propsDestructured[objName])?.recordRef
            : undefined) ??
          parentScope.destructuredContexts?.get(objName)?.recordRef;
        fieldName = fName;
      } else if (parts.length === 3) {
        const [rootObj, midProp, fName] = parts;
        if (parentScope.propsParam && rootObj === parentScope.propsParam) {
          recRef = parentScope.propBindings.get(midProp)?.recordRef;
        } else {
          recRef = parentScope.contextVars?.get(rootObj)?.get(midProp)?.recordRef;
        }
        fieldName = fName;
      }
      if (recRef && fieldName) {
        const field = recRef.fields.find((f) => f.fieldName === fieldName);
        if (!field) {
          throw new Error(
            `[Levia] Unknown field "${fieldName}" on reactive record in "${trimmed}".`,
          );
        }
        if (expectedScalarType && field.colRef.type !== expectedScalarType) {
          throw new Error(
            `[Levia] Reactive prop "${propName}" on <${childCompName}> expects Reactive<${expectedScalarType}>, but received Reactive<${field.colRef.type}>.`,
          );
        }
        return {
          kind: "reactive",
          colRef: field.colRef,
          parentExpr: trimmed,
          parentMountExpr: trimmed,
        };
      }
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
      if (gp?.degradedFromReactive && !gp.degradedRecordFields) {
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
      if (gp?.degradedFromReactive && !gp.degradedRecordFields) {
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
    if (destCtx?.degradedFromReactive && !destCtx.degradedRecordFields) {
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
      if (ctxBinding?.degradedFromReactive && !ctxBinding.degradedRecordFields) {
        return ctxBinding;
      }
    }
    // Case 5b (prod): frozen <List> item field (item.x) -> degrade to direct __item_* read with zero extra column
    if (
      !ctx.hmr &&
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
          degradedFromReactive: true,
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
    // Case 6: arbitrary scalar expression -> synthesize a scoped useMemo<T> column on frozenCtx.table
    if (expectedScalarType) {
      const sysRes = rewriteInScope(ctx, trimmed, "expr", parentScope, {
        mode: "system",
        rowVar: "__r",
        idVar: "__id",
        nextPolicy: "readonly",
        nextPolicyContext: "useMemo",
        debugLocals: ctx.debugLocals,
      });
      const mountRes = rewriteInScope(ctx, trimmed, "expr", parentScope, {
        mode: "mount",
        rowVar: "__r",
        idVar: "__id",
        nextPolicy: "readonly",
        nextPolicyContext: "useMemo",
        debugLocals: ctx.debugLocals,
      });

      const depsMap = new Map<string, ColumnRef>();
      for (const d of sysRes.deps) depsMap.set(`${d.tableIdx}:${d.colName}`, d);
      const trace = traceCallChain(
        trimmed,
        "expr",
        parentCallGraph,
        parentReactiveNames,
        parentListNames,
      );
      for (const rName of trace.reactiveReads) {
        const ref = parentScope.localReactive.get(rName);
        if (ref) {
          depsMap.set(`${ref.tableIdx}:${ref.colName}`, ref);
          continue;
        }
        const recRef = parentScope.localRecords.get(rName);
        if (recRef) {
          const hasDirectFieldDep = recRef.fields.some((f) =>
            depsMap.has(`${f.colRef.tableIdx}:${f.colRef.colName}`),
          );
          if (!hasDirectFieldDep) {
            for (const f of recRef.fields) {
              depsMap.set(`${f.colRef.tableIdx}:${f.colRef.colName}`, f.colRef);
            }
          }
        }
      }
      // Prod zero-column degradation: pure constant / 0-dep scalar expression (no __r / __id reads)
      if (
        !ctx.hmr &&
        depsMap.size === 0 &&
        !sysRes.usesId &&
        !/\b__r\b/.test(sysRes.code)
      ) {
        const wrap = (code: string) =>
          isAtomicExpression(code) ? code : `(${code})`;
        const expr = wrap(sysRes.code);
        const mountExpr = wrap(mountRes.code);
        return {
          kind: "plain",
          degradedFromReactive: true,
          parentExpr: expr,
          parentMountExpr: mountExpr,
        };
      }

      for (const d of depsMap.values()) {
        tables[d.tableIdx].subscribed.add(d.colName);
      }

      let colName = `__prop_${frozenCtx.childPrefix}${propName}`;
      let suffix = 0;
      while (frozenCtx.table.memos.has(colName)) {
        colName = `__prop_${frozenCtx.childPrefix}${propName}_${++suffix}`;
      }
      frozenCtx.table.memos.set(colName, { colName, type: expectedScalarType });

      const hookStep: FlattenedHookStep = {
        kind: "memo",
        guard: frozenCtx.guard,
        colName,
        type: expectedScalarType,
        sysCode: sysRes.code,
        sysAst: sysRes.ast,
        mountCode: mountRes.code,
        deps: [...depsMap.values()],
        usesId: sysRes.usesId,
        selfColReads: sysRes.selfColReads,
      };
      frozenCtx.seg.hookSteps.push(hookStep);

      const coercedAst = coerceExprAst(expectedScalarType, cloneAst(sysRes.ast));
      const initBlock = b.block([
        b.varDecl("const", "__v", coercedAst),
        b.exprStmt(
          b.assign(
            b.idx(b.memberChain(frozenCtx.table.archVar, "cols", colName), "__r"),
            b.id("__v"),
          ),
        ),
        b.ifStmt(
          b.memberChain(frozenCtx.table.archVar, "cols", `${colName}__prev`),
          b.exprStmt(
            b.assign(
              b.idx(
                b.memberChain(frozenCtx.table.archVar, "cols", `${colName}__prev`),
                "__r",
              ),
              b.id("__v"),
            ),
          ),
        ),
      ]);
      const bucket = getInitBucket(frozenCtx.seg, frozenCtx.guard);
      bucket.splice(frozenCtx.insertAt, 0, initBlock);

      const colRef: ColumnRef = {
        tableIdx: frozenCtx.table.index,
        colName,
        type: expectedScalarType,
        kind: "memo",
      };
      return {
        kind: "reactive",
        colRef,
        parentExpr: trimmed,
        parentMountExpr: trimmed,
      };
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
  const directRecSetter = parentScope.localRecordSetters.get(trimmed);
  if (directRecSetter) {
    const recordRef = parentScope.localRecords.get(directRecSetter);
    if (recordRef) {
      return {
        kind: "setter",
        recordRef,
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
      if (gp?.kind === "setter" && (gp.colRef || gp.recordRef)) return gp;
    }
  }
  const setterDestPropKey = parentScope.propsDestructured?.[trimmed];
  if (setterDestPropKey !== undefined) {
    const gp = parentScope.propBindings.get(setterDestPropKey);
    if (gp?.kind === "setter" && (gp.colRef || gp.recordRef)) return gp;
  }
  const setterDestCtx = parentScope.destructuredContexts?.get(trimmed);
  if (setterDestCtx?.kind === "setter" && (setterDestCtx.colRef || setterDestCtx.recordRef)) {
    return setterDestCtx;
  }
  const setterDotIdx = trimmed.indexOf(".");
  if (setterDotIdx > 0 && parentScope.contextVars) {
    const objName = trimmed.slice(0, setterDotIdx);
    const fieldName = trimmed.slice(setterDotIdx + 1);
    const ctxBinding = parentScope.contextVars.get(objName)?.get(fieldName);
    if (ctxBinding?.kind === "setter" && (ctxBinding.colRef || ctxBinding.recordRef)) {
      return ctxBinding;
    }
  }

  const allParentSetters = new Map<string, string>([
    ...parentScope.localSetters,
    ...parentScope.localRecordSetters,
  ]);
  const trace = traceCallChain(
    trimmed,
    "expr",
    parentCallGraph,
    parentReactiveNames,
    parentListNames,
    allParentSetters,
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

  const sysRes = rewriteInScope(ctx, trimmed, "expr", parentScope, {
    mode: "system",
    rowVar: "__r",
    idVar: "__id",
    nextPolicy: isEvent ? "callback" : "readonly",
    nextPolicyContext: "prop binding",
    branchGuard: isEvent ? frozenCtx.guard : undefined,
  });
  const mountRes = rewriteInScope(ctx, trimmed, "expr", parentScope, {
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
          bucket.splice(frozenCtx.insertAt, 0, ...parseJsStmts(initStmt));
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


export function resolveProviderChain(
  ctx: FlattenContext,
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
  const { contextDeclMap } = ctx;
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
        resolveChildPropBinding(ctx, 
          p.propName,
          p.expr,
          fType.kind,
          fType.scalarType,
          fType.recordFields,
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
