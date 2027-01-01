import type { AtomicType } from "levia-js";
import { analyze, type Scope } from "periscopic";
import isReference from "is-reference";
import { walk } from "estree-walker";
import { findMemberCall, parseSnippetWithOxc } from "../ast.js";
import { b, cloneAst, parseJsStmts, printExpr, type AstNode } from "../ast-builder.js";
import type {
  ComponentIR,
  HostGuardIR,
  ListDeclIR,
} from "../ir.js";
import { buildCallGraph, traceCallChain } from "../call-graph.js";
import {
  coerceExpr,
  coerceExprAst,
  formatColRead,
  makeRowAccessExpr,
  type ColumnRef,
  type FlattenedBranch,
  type FlattenedHookStep,
  type FlattenedHost,
  type FlattenedHostProp,
  type FlattenedResource,
  type PropBinding,
  type RecordRef,
  type SystemSegment,
  type TableSpec,
} from "../plan.js";
import {
  addInitLine,
  addInitStmt,
  checkNoTopLevelListCalls,
  getInitBucket,
  type FlattenContext,
  type InstanceScope,
  type PendingLoopExpansion,
} from "./context.js";
import { rewriteInScope } from "./rewrite-scope.js";
import {
  resolveChildPropBinding,
  resolveProviderChain,
} from "./props-and-context.js";
import { expandLoopBody } from "./expand-loop.js";

function collectPatternBindingIds(
  pattern: any,
  bindingSet: ReadonlySet<string>,
  outIds: any[],
  shorthandProps: any[],
): void {
  if (!pattern) return;
  switch (pattern.type) {
    case "Identifier":
      if (bindingSet.has(pattern.name)) outIds.push(pattern);
      return;
    case "ObjectPattern":
      for (const prop of pattern.properties ?? []) {
        if (prop.type === "RestElement") {
          collectPatternBindingIds(prop.argument, bindingSet, outIds, shorthandProps);
        } else if (prop.type === "Property") {
          if (
            prop.shorthand &&
            prop.value?.type === "Identifier" &&
            bindingSet.has(prop.value.name)
          ) {
            shorthandProps.push(prop);
          }
          collectPatternBindingIds(prop.value, bindingSet, outIds, shorthandProps);
        }
      }
      return;
    case "ArrayPattern":
      for (const elem of pattern.elements ?? []) {
        if (elem) collectPatternBindingIds(elem, bindingSet, outIds, shorthandProps);
      }
      return;
    case "RestElement":
      collectPatternBindingIds(pattern.argument, bindingSet, outIds, shorthandProps);
      return;
    case "AssignmentPattern":
      collectPatternBindingIds(pattern.left, bindingSet, outIds, shorthandProps);
      return;
  }
}

function renameTopLevelBindings(
  stmts: AstNode[],
  bindings: readonly string[],
  prefix: string,
): AstNode[] {
  if (!prefix || bindings.length === 0) return stmts;
  const bindingSet = new Set(bindings);
  const program: AstNode = { type: "Program", body: stmts, sourceType: "module" };
  const analyzed = analyze(program as any);
  const scopeMap = analyzed.map;
  const rootScope = analyzed.scope;

  const idsToRename = new Set<any>();
  const shorthandProps: any[] = [];

  for (const stmt of stmts) {
    if (stmt.type === "VariableDeclaration") {
      for (const decl of stmt.declarations ?? []) {
        const declIds: any[] = [];
        collectPatternBindingIds(decl.id, bindingSet, declIds, shorthandProps);
        for (const id of declIds) idsToRename.add(id);
      }
    } else if (
      (stmt.type === "FunctionDeclaration" || stmt.type === "ClassDeclaration") &&
      stmt.id?.type === "Identifier" &&
      bindingSet.has(stmt.id.name)
    ) {
      idsToRename.add(stmt.id);
    }
  }

  let currentScope: Scope = rootScope;
  walk(program as any, {
    enter(node: any, parent: any) {
      const nextScope = scopeMap.get(node);
      if (nextScope) currentScope = nextScope;
      if (
        node.type === "Identifier" &&
        bindingSet.has(node.name) &&
        isReference(node, parent) &&
        currentScope.find_owner(node.name) === rootScope
      ) {
        idsToRename.add(node);
        if (parent?.type === "Property" && parent.shorthand && parent.value === node) {
          shorthandProps.push(parent);
        }
      }
    },
    leave(node: any) {
      if (scopeMap.get(node)) {
        currentScope = currentScope.parent ?? rootScope;
      }
    },
  });

  for (const prop of shorthandProps) {
    prop.shorthand = false;
  }
  for (const id of idsToRename) {
    id.name = `${prefix}${id.name}`;
  }
  return stmts;
}

export function expandComponent(
  ctx: FlattenContext,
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
  stablePath?: string,
): SystemSegment {
  const {
    compMap,
    tables,
    setterInitHooks,
    recordInitHooks,
    recordSetterInitHooks,
    createTable,
    createSegment,
  } = ctx;
  if (ancestors.has(comp.name)) {
    throw new Error(
      `[Levia] Recursive component "${comp.name}" is not supported.`,
    );
  }
  const nextAncestors = new Set(ancestors);
  nextAncestors.add(comp.name);

  const compOrigName = comp.origName ?? comp.name;
  const curStablePath = stablePath ?? table.stableKey;
  table.components.push({
    name: compOrigName,
    ...(comp.sourceFile ? { sourceFile: comp.sourceFile } : {}),
    stablePath: curStablePath,
  });
  const relPrefix =
    curStablePath === table.stableKey
      ? ""
      : `${curStablePath.slice(table.stableKey.length + 1)}.`;

  const localReactive = new Map<string, ColumnRef>();
  const localRecords = new Map<string, RecordRef>();
  const localSetters = new Map<string, string>();
  const localRecordSetters = new Map<string, string>();
  const localLists = new Map<string, { tableIdx: number; colName: string; decl: ListDeclIR }>();
  const localResources = new Map<string, { tableIdx: number; colName: string }>();
  const localStatics = new Map<string, { tableIdx: number; colName: string; mutable: boolean }>();

  for (const a of comp.atomics) {
    const logicalKey = `${relPrefix}${a.name}`;
    table.stableStateCols.push(logicalKey);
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
      ...(a.loc ? { loc: a.loc } : {}),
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
  for (const rec of comp.records ?? []) {
    table.stableStateCols.push(`${relPrefix}${rec.name}`);
    const recColName = `${prefix}${rec.name}`;
    const fieldRefs: Array<{ fieldName: string; colRef: ColumnRef }> = [];
    const tableFields: Array<{
      fieldName: string;
      colName: string;
      type: AtomicType;
    }> = [];
    for (const f of rec.fields) {
      const colName = `${recColName}__${f.name}`;
      const bitIdx = table.atomics.size;
      const wordIdx = Math.floor(bitIdx / 30);
      const bitMask = 1 << (bitIdx % 30);
      table.atomics.set(colName, {
        colName,
        type: f.type,
        bitIdx,
        wordIdx,
        bitMask,
      });
      fieldRefs.push({
        fieldName: f.name,
        colRef: {
          tableIdx: table.index,
          colName,
          type: f.type,
          kind: "atomic",
        },
      });
      tableFields.push({ fieldName: f.name, colName, type: f.type });
    }
    table.records.set(recColName, {
      recColName,
      ...(rec.loc ? { loc: rec.loc } : {}),
      fields: tableFields,
    });
    localRecords.set(rec.name, {
      tableIdx: table.index,
      recColName,
      fields: fieldRefs,
    });
    if (rec.setterName) {
      localRecordSetters.set(rec.setterName, rec.name);
    }
  }
  const localMemoCols = new Set<string>();
  for (const m of comp.memos) {
    if (m.fields) {
      const recColName = `${prefix}${m.name}`;
      const fieldRefs: Array<{ fieldName: string; colRef: ColumnRef }> = [];
      const tableFields: Array<{
        fieldName: string;
        colName: string;
        type: AtomicType;
      }> = [];
      for (const f of m.fields) {
        const colName = `${recColName}__${f.name}`;
        table.memos.set(colName, { colName, type: f.type });
        localMemoCols.add(colName);
        fieldRefs.push({
          fieldName: f.name,
          colRef: {
            tableIdx: table.index,
            colName,
            type: f.type,
            kind: "memo",
          },
        });
        tableFields.push({ fieldName: f.name, colName, type: f.type });
      }
      table.records.set(recColName, {
        recColName,
        isMemo: true,
        ...(m.loc ? { loc: m.loc } : {}),
        fields: tableFields,
      });
      localRecords.set(m.name, {
        tableIdx: table.index,
        recColName,
        fields: fieldRefs,
      });
    } else {
      const colName = `${prefix}${m.name}`;
      table.memos.set(colName, { colName, type: m.type! });
      localMemoCols.add(colName);
      localReactive.set(m.name, {
        tableIdx: table.index,
        colName,
        type: m.type!,
        kind: "memo",
      });
    }
  }
  for (const l of comp.lists ?? []) {
    const colName = `${prefix}__list_${l.name}`;
    if (!l.name.startsWith("__part_")) {
      const logicalKey = `${relPrefix}${l.name}`;
      table.stableListCols.push(logicalKey);
    }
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
    localRecords,
    localSetters,
    localRecordSetters,
    localLists,
    localResources,
    localStatics,
    loopItem,
    guard,
  };

  const allReactiveNames = new Set<string>([
    ...localReactive.keys(),
    ...localRecords.keys(),
  ]);
  const allSetterMap = new Map<string, string>([
    ...localSetters,
    ...localRecordSetters,
  ]);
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
    allSetterMap,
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
  for (const rec of comp.records ?? []) {
    table.stableStateCols.push(`${relPrefix}${rec.name}`);
    const recColName = `${prefix}${rec.name}`;
    if (rec.setterName) {
      recordSetterInitHooks.push({
        table,
        recColName,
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
      const res = rewriteInScope(ctx, step.code, "body", scope, {
        mode: "mount",
        rowVar: "__r",
        idVar: "__id",
        nextPolicy: "init",
        directMountLocals,
        localJsPrefix: prefix,
      });
      if (prefix && step.bindings.length > 0) {
        addInitStmt(
          initialSeg,
          guard,
          ...renameTopLevelBindings(parseJsStmts(res.code), step.bindings, prefix),
        );
      } else {
        addInitLine(initialSeg, guard, res.code);
      }
      for (const b of step.bindings) {
        directMountLocals.add(b);
      }
    } else if (step.kind === "list") {
      const l = comp.lists![step.index];
      const colName = localLists.get(l.name)!.colName;
      const fieldsSpec = JSON.stringify(l.fields);
      let initArg = "undefined";
      let initSig = "undefined";
      if (l.initialItemsExpr !== undefined) {
        const res = rewriteInScope(ctx, l.initialItemsExpr, "expr", scope, {
          mode: "mount",
          rowVar: "__r",
          idVar: "__id",
          nextPolicy: "init",
          directMountLocals,
          localJsPrefix: prefix,
        });
        initArg = res.code;
        initSig = printExpr(cloneAst(res.ast));
      }
      const isUserList = !l.name.startsWith("__part_");
      if (isUserList) {
        table.hmrListBindings.push({
          logicalKey: `${relPrefix}${l.name}`,
          colName,
          initSig,
        });
      }
      const hmrListArg =
        ctx.hmr && isUserList
          ? `((__hl) => __hl && __hl.init === ${JSON.stringify(initSig)} && __r < __hl.values.length ? __hl.values[__r] : (${initArg}))(__hmrSnap?.[${JSON.stringify(table.stableKey)}]?.lists?.[${JSON.stringify(`${relPrefix}${l.name}`)}])`
          : initArg;
      addInitLine(
        initialSeg,
        guard,
        `${table.archVar}.cols.${colName}[__r] = createList(${fieldsSpec}, ${hmrListArg});`,
      );
      initialSeg.initializedLists.add(colName);
    } else if (step.kind === "atomic") {
      const a = comp.atomics[step.index];
      const colName = `${prefix}${a.name}`;
      const res = rewriteInScope(ctx, a.initExpr, "expr", scope, {
        mode: "mount",
        rowVar: "__r",
        idVar: "__id",
        nextPolicy: "init",
        directMountLocals,
        localJsPrefix: prefix,
        ...(a.initAst ? { sourceAst: a.initAst } : {}),
      });
      const initSig = printExpr(cloneAst(res.ast));
      table.hmrStateBindings.push({
        logicalKey: `${relPrefix}${a.name}`,
        colName,
        type: a.type,
        initSig,
      });
      const coercedAst = coerceExprAst(a.type, cloneAst(res.ast));
      const hmrRestoreStmts: AstNode[] = ctx.hmr
        ? parseJsStmts(
            `if (__hmrSnap) { const __hs = __hmrSnap[${JSON.stringify(table.stableKey)}]?.states?.[${JSON.stringify(`${relPrefix}${a.name}`)}]; if (__hs && __hs.type === ${JSON.stringify(a.type)} && __hs.init === ${JSON.stringify(initSig)} && __r < __hs.values.length) __v = __hs.values[__r]; }`,
          )
        : [];
      addInitStmt(
        initialSeg,
        guard,
        b.block([
          b.varDecl(ctx.hmr ? "let" : "const", "__v", coercedAst, a.loc),
          ...hmrRestoreStmts,
          b.exprStmt(b.assign(b.idx(b.memberChain(table.archVar, "cols", colName), "__r"), b.id("__v"))),
          b.exprStmt(b.assign(b.idx(b.memberChain(table.archVar, "cols", `${colName}__next`), "__r"), b.id("__v"))),
          b.ifStmt(
            b.memberChain(table.archVar, "cols", `${colName}__prev`),
            b.exprStmt(b.assign(b.idx(b.memberChain(table.archVar, "cols", `${colName}__prev`), "__r"), b.id("__v"))),
          ),
        ]),
      );
    } else if (step.kind === "record") {
      const rec = comp.records![step.index];
      const recColName = `${prefix}${rec.name}`;
      const recMeta = table.records.get(recColName)!;
      const { ast: initAst, text: initText } = parseSnippetWithOxc(
        rec.initExpr,
        "expr",
      );
      let initObjNode: any = initAst;
      while (initObjNode?.type === "ParenthesizedExpression") {
        initObjNode = initObjNode.expression;
      }

      let usedLiteralFastPath = false;
      if (initObjNode?.type === "ObjectExpression") {
        const propNodes = new Map<string, any>();
        let allPlain = true;
        for (const p of initObjNode.properties ?? []) {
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
        if (
          allPlain &&
          recMeta.fields.every((f) => propNodes.has(f.fieldName))
        ) {
          usedLiteralFastPath = true;
          for (const f of recMeta.fields) {
            const valNode = propNodes.get(f.fieldName)!;
            const rawFieldExpr = initText.slice(valNode.start, valNode.end);
            const fRes = rewriteInScope(ctx, rawFieldExpr, "expr", scope, {
              mode: "mount",
              rowVar: "__r",
              idVar: "__id",
              nextPolicy: "init",
              directMountLocals,
              localJsPrefix: prefix,
            });
            const fInitSig = printExpr(cloneAst(fRes.ast));
            table.hmrStateBindings.push({
              logicalKey: `${relPrefix}${rec.name}.${f.fieldName}`,
              colName: f.colName,
              type: f.type,
              initSig: fInitSig,
            });
            const coerced = coerceExpr(f.type, fRes.code);
            const hmrFieldRestore = ctx.hmr
              ? `if (__hmrSnap) { const __hs = __hmrSnap[${JSON.stringify(table.stableKey)}]?.states?.[${JSON.stringify(`${relPrefix}${rec.name}.${f.fieldName}`)}]; if (__hs && __hs.type === ${JSON.stringify(f.type)} && __hs.init === ${JSON.stringify(fInitSig)} && __r < __hs.values.length) __v = __hs.values[__r]; }`
              : "";
            addInitLine(
              initialSeg,
              guard,
              `{ ${ctx.hmr ? "let" : "const"} __v = ${coerced}; ${hmrFieldRestore} ${table.archVar}.cols.${f.colName}[__r] = __v; ${table.archVar}.cols.${f.colName}__next[__r] = __v; if (${table.archVar}.cols.${f.colName}__prev) ${table.archVar}.cols.${f.colName}__prev[__r] = __v; }`,
            );
          }
        }
      }
      if (!usedLiteralFastPath) {
        const res = rewriteInScope(ctx, rec.initExpr, "expr", scope, {
          mode: "mount",
          rowVar: "__r",
          idVar: "__id",
          nextPolicy: "init",
          directMountLocals,
          localJsPrefix: prefix,
        });
        const recInitSig = printExpr(cloneAst(res.ast));
        const fieldInits = recMeta.fields
          .map((f) => {
            const fInitSig = `${recInitSig}.${f.fieldName}`;
            table.hmrStateBindings.push({
              logicalKey: `${relPrefix}${rec.name}.${f.fieldName}`,
              colName: f.colName,
              type: f.type,
              initSig: fInitSig,
            });
            const coerced = coerceExpr(f.type, `__rec.${f.fieldName}`);
            const hmrFieldRestore = ctx.hmr
              ? `if (__hmrSnap) { const __hs = __hmrSnap[${JSON.stringify(table.stableKey)}]?.states?.[${JSON.stringify(`${relPrefix}${rec.name}.${f.fieldName}`)}]; if (__hs && __hs.type === ${JSON.stringify(f.type)} && __hs.init === ${JSON.stringify(fInitSig)} && __r < __hs.values.length) __v = __hs.values[__r]; }`
              : "";
            return `{ ${ctx.hmr ? "let" : "const"} __v = ${coerced}; ${hmrFieldRestore} ${table.archVar}.cols.${f.colName}[__r] = __v; ${table.archVar}.cols.${f.colName}__next[__r] = __v; if (${table.archVar}.cols.${f.colName}__prev) ${table.archVar}.cols.${f.colName}__prev[__r] = __v; }`;
          })
          .join(" ");
        addInitLine(
          initialSeg,
          guard,
          `{ const __rec = (${res.code}); ${fieldInits} }`,
        );
      }
      // Record lazy-synced cache init hook right after field columns are initialized
      recordInitHooks.push({
        table,
        recColName,
        fields: recMeta.fields,
        bucket: getInitBucket(initialSeg, guard),
        insertAt: getInitBucket(initialSeg, guard).length,
      });
    } else if (step.kind === "memo") {
      const m = comp.memos[step.index];
      const trace = traceCallChain(
        m.expr,
        "expr",
        callGraph,
        allReactiveNames,
        allListNames,
        allSetterMap,
      );
      if (trace.setterViolations.length > 0) {
        const v = trace.setterViolations[0];
        const via = v.via ? ` via "${v.via}()"` : "";
        throw new Error(
          `[Levia] useMemo "${m.name}" cannot call "${v.setterName}()"${via}.`,
        );
      }

      if (m.fields) {
        const recColName = `${prefix}${m.name}`;
        const recMeta = table.records.get(recColName)!;
        const depsMap = new Map<string, ColumnRef>();
        const recSelfColReads = new Set<string>();
        let usesId = false;
        let sysCode = "";
        let sysAst: any;
        let mountCode = "";
        const recordFieldsOut: Array<{
          fieldName: string;
          colName: string;
          type: AtomicType;
          sysFieldExpr?: string;
          sysFieldAst?: any;
        }> = [];

        // Zero-alloc object literal fast path: useMemo<T>(() => ({ x: ..., y: ... }))
        const parsedMemo = m.exprAst
          ? { ast: m.exprAst, text: m.expr }
          : parseSnippetWithOxc(m.expr, "expr");
        let objNode: any = parsedMemo.ast;
        while (objNode?.type === "ParenthesizedExpression") {
          objNode = objNode.expression;
        }
        let usedLiteralFastPath = false;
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
          if (
            allPlain &&
            recMeta.fields.every((f) => propNodes.has(f.fieldName))
          ) {
            usedLiteralFastPath = true;
            for (const f of recMeta.fields) {
              const valNode = propNodes.get(f.fieldName)!;
              const rawFieldExpr = m.exprAst
                ? ""
                : parsedMemo.text.slice(valNode.start, valNode.end);
              const fSys = rewriteInScope(ctx, rawFieldExpr, "expr", scope, {
                mode: "system",
                rowVar: "__r",
                idVar: "__id",
                nextPolicy: "readonly",
                nextPolicyContext: "useMemo",
                ...(m.exprAst ? { sourceAst: valNode } : {}),
              });
              const fMount = rewriteInScope(ctx, rawFieldExpr, "expr", scope, {
                mode: "mount",
                rowVar: "__r",
                idVar: "__id",
                nextPolicy: "readonly",
                nextPolicyContext: "useMemo",
                directMountLocals,
                localJsPrefix: prefix,
                ...(m.exprAst ? { sourceAst: valNode } : {}),
              });
              for (const d of fSys.deps) {
                depsMap.set(`${d.tableIdx}:${d.colName}`, d);
              }
              for (const c of fSys.selfColReads) recSelfColReads.add(c);
              if (fSys.usesId) usesId = true;
              recordFieldsOut.push({
                fieldName: f.fieldName,
                colName: f.colName,
                type: f.type,
                sysFieldExpr: fSys.code,
                sysFieldAst: fSys.ast,
              });
              const coerced = coerceExpr(f.type, fMount.code);
              addInitLine(
                initialSeg,
                guard,
                `{ const __v = ${coerced}; ${table.archVar}.cols.${f.colName}[__r] = __v; if (${table.archVar}.cols.${f.colName}__prev) ${table.archVar}.cols.${f.colName}__prev[__r] = __v; }`,
              );
            }
          }
        }

        if (!usedLiteralFastPath) {
          const sysRes = rewriteInScope(ctx, m.expr, "expr", scope, {
            mode: "system",
            rowVar: "__r",
            idVar: "__id",
            nextPolicy: "readonly",
            nextPolicyContext: "useMemo",
            debugLocals: ctx.debugLocals,
            ...(m.exprAst ? { sourceAst: m.exprAst } : {}),
          });
          const mountRes = rewriteInScope(ctx, m.expr, "expr", scope, {
            mode: "mount",
            rowVar: "__r",
            idVar: "__id",
            nextPolicy: "readonly",
            nextPolicyContext: "useMemo",
            directMountLocals,
            localJsPrefix: prefix,
            debugLocals: ctx.debugLocals,
            ...(m.exprAst ? { sourceAst: m.exprAst } : {}),
          });
          sysCode = sysRes.code;
          sysAst = sysRes.ast;
          mountCode = mountRes.code;
          usesId = sysRes.usesId;
          for (const d of sysRes.deps) {
            depsMap.set(`${d.tableIdx}:${d.colName}`, d);
          }
          for (const c of sysRes.selfColReads) recSelfColReads.add(c);
          for (const f of recMeta.fields) {
            recordFieldsOut.push({
              fieldName: f.fieldName,
              colName: f.colName,
              type: f.type,
            });
          }
          const fieldInits = recMeta.fields
            .map((f) => {
              const coerced = coerceExpr(f.type, `__rec.${f.fieldName}`);
              return `{ const __v = ${coerced}; ${table.archVar}.cols.${f.colName}[__r] = __v; if (${table.archVar}.cols.${f.colName}__prev) ${table.archVar}.cols.${f.colName}__prev[__r] = __v; }`;
            })
            .join(" ");
          addInitLine(
            initialSeg,
            guard,
            `{ const __rec = (${mountRes.code}); ${fieldInits} }`,
          );
        }

        for (const rName of trace.reactiveReads) {
          const ref = localReactive.get(rName);
          if (ref) {
            depsMap.set(`${ref.tableIdx}:${ref.colName}`, ref);
            continue;
          }
          const recRef = localRecords.get(rName);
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

        for (const d of depsMap.values()) {
          if (
            d.tableIdx === table.index &&
            d.kind === "memo" &&
            localMemoCols.has(d.colName) &&
            !declaredMemos.has(d.colName)
          ) {
            throw new Error(
              `[Levia] Hook order violation in "${comp.name}": useMemo "${m.name}" depends on undeclared memo.`,
            );
          }
          tables[d.tableIdx].subscribed.add(d.colName);
        }

        for (const f of recMeta.fields) {
          declaredMemos.add(f.colName);
        }
        recordInitHooks.push({
          table,
          recColName,
          fields: recMeta.fields,
          bucket: getInitBucket(initialSeg, guard),
          insertAt: getInitBucket(initialSeg, guard).length,
        });

        const hookStep: FlattenedHookStep = {
          kind: "memo",
          guard,
          recordFields: recordFieldsOut,
          sysCode,
          ...(sysAst ? { sysAst } : {}),
          mountCode,
          deps: [...depsMap.values()],
          usesId,
          selfColReads: recSelfColReads,
          ...(m.loc ? { loc: m.loc } : {}),
        };
        memoAnalyzed.set(step.index, hookStep);
        initialSeg.hookSteps.push(hookStep);
        continue;
      }

      const colName = `${prefix}${m.name}`;
      const sysRes = rewriteInScope(ctx, m.expr, "expr", scope, {
        mode: "system",
        rowVar: "__r",
        idVar: "__id",
        nextPolicy: "readonly",
        nextPolicyContext: "useMemo",
        debugLocals: ctx.debugLocals,
        ...(m.exprAst ? { sourceAst: m.exprAst } : {}),
      });
      const mountRes = rewriteInScope(ctx, m.expr, "expr", scope, {
        mode: "mount",
        rowVar: "__r",
        idVar: "__id",
        nextPolicy: "readonly",
        nextPolicyContext: "useMemo",
        directMountLocals,
        localJsPrefix: prefix,
        debugLocals: ctx.debugLocals,
        ...(m.exprAst ? { sourceAst: m.exprAst } : {}),
      });

      const depsMap = new Map<string, ColumnRef>();
      for (const d of sysRes.deps) depsMap.set(`${d.tableIdx}:${d.colName}`, d);
      for (const rName of trace.reactiveReads) {
        const ref = localReactive.get(rName);
        if (ref) {
          depsMap.set(`${ref.tableIdx}:${ref.colName}`, ref);
          continue;
        }
        const recRef = localRecords.get(rName);
        if (recRef) {
          // Preserve field-level granularity if sysRes already tracked specific fields of this record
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

      for (const d of depsMap.values()) {
        if (
          d.tableIdx === table.index &&
          d.kind === "memo" &&
          localMemoCols.has(d.colName) &&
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
        type: m.type!,
        sysCode: sysRes.code,
        sysAst: sysRes.ast,
        mountCode: mountRes.code,
        deps: [...depsMap.values()],
        usesId: sysRes.usesId,
        selfColReads: sysRes.selfColReads,
        ...(m.loc ? { loc: m.loc } : {}),
      };
      memoAnalyzed.set(step.index, hookStep);
      initialSeg.hookSteps.push(hookStep);

      const coercedAst = coerceExprAst(m.type!, cloneAst(mountRes.ast));
      addInitStmt(
        initialSeg,
        guard,
        b.block([
          b.varDecl("const", "__v", coercedAst, coercedAst.loc ?? m.loc),
          b.exprStmt(b.assign(b.idx(b.memberChain(table.archVar, "cols", colName), "__r"), b.id("__v"))),
          b.ifStmt(
            b.memberChain(table.archVar, "cols", `${colName}__prev`),
            b.exprStmt(b.assign(b.idx(b.memberChain(table.archVar, "cols", `${colName}__prev`), "__r"), b.id("__v"))),
          ),
        ]),
      );
    } else if (step.kind === "effect") {
      const eff = comp.effects[step.index];
      const deps: ColumnRef[] = [];
      const addDepCol = (colRef: ColumnRef) => {
        deps.push(colRef);
        tables[colRef.tableIdx].subscribed.add(colRef.colName);
      };
      const addRecordDeps = (recRef: RecordRef, fieldName?: string) => {
        if (fieldName !== undefined) {
          const f = recRef.fields.find((x) => x.fieldName === fieldName);
          if (!f) {
            throw new Error(
              `[Levia] Unknown record field "${fieldName}" in useEffect dependency of "${comp.name}".`,
            );
          }
          addDepCol(f.colRef);
        } else {
          for (const f of recRef.fields) addDepCol(f.colRef);
        }
      };
      for (const dep of eff.deps) {
        if (comp.propsParam && dep.startsWith(`${comp.propsParam}.`)) {
          const rest = dep.slice(comp.propsParam.length + 1);
          const dotIdx = rest.indexOf(".");
          if (dotIdx > 0) {
            const propKey = rest.slice(0, dotIdx);
            const fieldName = rest.slice(dotIdx + 1);
            const binding = propBindings.get(propKey);
            if (binding?.degradedFromReactive && binding.degradedRecordFields?.has(fieldName)) {
              continue;
            }
            if (!binding || binding.kind !== "reactive" || !binding.recordRef) {
              throw new Error(
                `[Levia] Unknown reactive record prop dependency "${dep}" in "${comp.name}".`,
              );
            }
            addRecordDeps(binding.recordRef, fieldName);
          } else {
            const binding = propBindings.get(rest);
            if (binding?.degradedFromReactive) {
              continue;
            }
            if (!binding || binding.kind !== "reactive" || (!binding.colRef && !binding.recordRef)) {
              throw new Error(
                `[Levia] Unknown reactive prop dependency "${dep}" in "${comp.name}".`,
              );
            }
            if (binding.colRef) addDepCol(binding.colRef);
            else addRecordDeps(binding.recordRef!);
          }
        } else if (comp.propsDestructured && dep in comp.propsDestructured) {
          const propKey = comp.propsDestructured[dep];
          const binding = propBindings.get(propKey);
          if (binding?.degradedFromReactive) {
            continue;
          }
          if (!binding || binding.kind !== "reactive" || (!binding.colRef && !binding.recordRef)) {
            throw new Error(
              `[Levia] Dependency "${dep}" is a static prop, not Reactive<T>, in "${comp.name}".`,
            );
          }
          if (binding.colRef) addDepCol(binding.colRef);
          else addRecordDeps(binding.recordRef!);
        } else if (destructuredContexts.has(dep)) {
          const binding = destructuredContexts.get(dep)!;
          if (binding.degradedFromReactive) {
            continue;
          }
          if (binding.kind !== "reactive" || (!binding.colRef && !binding.recordRef)) {
            throw new Error(
              `[Levia] Dependency "${dep}" is a static context field, not Reactive<T>, in "${comp.name}".`,
            );
          }
          if (binding.colRef) addDepCol(binding.colRef);
          else addRecordDeps(binding.recordRef!);
        } else if (dep.includes(".")) {
          const parts = dep.split(".");
          if (parts.length === 2) {
            const [objName, fieldName] = parts;
            const localRec = localRecords.get(objName);
            if (localRec) {
              addRecordDeps(localRec, fieldName);
              continue;
            }
            if (comp.propsDestructured && objName in comp.propsDestructured) {
              const binding = propBindings.get(comp.propsDestructured[objName]);
              if (binding?.degradedFromReactive && binding.degradedRecordFields?.has(fieldName)) {
                continue;
              }
              if (binding?.kind === "reactive" && binding.recordRef) {
                addRecordDeps(binding.recordRef, fieldName);
                continue;
              }
            }
            const destCtx = destructuredContexts.get(objName);
            if (destCtx?.degradedFromReactive && destCtx.degradedRecordFields?.has(fieldName)) {
              continue;
            }
            if (destCtx?.kind === "reactive" && destCtx.recordRef) {
              addRecordDeps(destCtx.recordRef, fieldName);
              continue;
            }
            const ctxMap = contextVars.get(objName);
            const binding = ctxMap?.get(fieldName);
            if (binding?.degradedFromReactive) {
              continue;
            }
            if (binding && binding.kind === "reactive") {
              if (binding.colRef) addDepCol(binding.colRef);
              else if (binding.recordRef) addRecordDeps(binding.recordRef);
              continue;
            }
            throw new Error(
              `[Levia] Unknown or non-reactive dependency "${dep}" in "${comp.name}".`,
            );
          } else if (parts.length === 3) {
            const [objName, midProp, fieldName] = parts;
            const ctxMap = contextVars.get(objName);
            const binding = ctxMap?.get(midProp);
            if (binding?.degradedFromReactive && binding.degradedRecordFields?.has(fieldName)) {
              continue;
            }
            if (binding?.kind === "reactive" && binding.recordRef) {
              addRecordDeps(binding.recordRef, fieldName);
              continue;
            }
            throw new Error(
              `[Levia] Unknown or non-reactive dependency "${dep}" in "${comp.name}".`,
            );
          } else {
            throw new Error(
              `[Levia] Unknown or non-reactive dependency "${dep}" in "${comp.name}".`,
            );
          }
        } else {
          const ref = localReactive.get(dep);
          if (ref) {
            addDepCol(ref);
            continue;
          }
          const recRef = localRecords.get(dep);
          if (recRef) {
            addRecordDeps(recRef);
            continue;
          }
          throw new Error(
            `[Levia] Unknown dependency "${dep}" in useEffect of "${comp.name}".`,
          );
        }
      }

      const sysRes = rewriteInScope(ctx, eff.body, "body", scope, {
        mode: "system",
        rowVar: "__r",
        idVar: "__id",
        nextPolicy: "callback",
        debugLocals: ctx.debugLocals,
        ...(eff.bodyAst ? { sourceAst: eff.bodyAst } : {}),
      });
      const mountRes = rewriteInScope(ctx, eff.body, "body", scope, {
        mode: "mount",
        rowVar: "__r",
        idVar: "__id",
        nextPolicy: "callback",
        directMountLocals,
        localJsPrefix: prefix,
        wrapEarlyReturn: true,
        debugLocals: ctx.debugLocals,
        ...(eff.bodyAst ? { sourceAst: eff.bodyAst } : {}),
      });
      const hookStep: FlattenedHookStep = {
        kind: "effect",
        guard,
        sysCode: sysRes.code,
        sysStmts: sysRes.stmts,
        mountCode: mountRes.code,
        deps,
        usesId: sysRes.usesId,
        selfColReads: sysRes.selfColReads,
        inlineStagedWords: sysRes.inlineStagedWords,
        usesDirty: sysRes.usesDirty,
        ...(eff.loc ? { loc: eff.loc } : {}),
      };
      effectAnalyzed.set(step.index, hookStep);
      initialSeg.hookSteps.push(hookStep);

      if (ctx.hmr) {
        const effKey = `${relPrefix}eff#${step.index}`;
        const effAstForSig =
          eff.bodyAst ?? parseSnippetWithOxc(eff.body, "body").ast;
        const bodySig = printExpr(cloneAst(effAstForSig));
        const depAccessors = deps.map((d) =>
          formatColRead(
            makeRowAccessExpr(
              tables,
              d.tableIdx,
              table.index,
              d.colName,
              "__r",
              "__id",
              false,
            ),
            d.type,
          ),
        );
        table.hmrEffectBindings.push({
          logicalKey: effKey,
          bodySig,
          depAccessors,
        });
        const depChecks = depAccessors
          .map((acc, idx) => `Object.is(__hd[${idx}], ${acc})`)
          .join(" && ");
        const condExpr =
          depChecks.length > 0
            ? `__hd && __hd.length === ${depAccessors.length} && ${depChecks}`
            : `__hd && __hd.length === 0`;
        addInitStmt(
          initialSeg,
          guard,
          b.block([
            ...parseJsStmts(`
              let __hmrSkipEff = false;
              if (__hmrSnap) {
                const __he = __hmrSnap[${JSON.stringify(table.stableKey)}]?.effects?.[${JSON.stringify(effKey)}];
                if (__he && __he.bodySig === ${JSON.stringify(bodySig)} && __r < __he.deps.length) {
                  const __hd = __he.deps[__r];
                  if (${condExpr}) __hmrSkipEff = true;
                }
              }
            `),
            b.ifStmt(
              b.unary("!", b.id("__hmrSkipEff")),
              cloneAst(mountRes.stmts),
            ),
          ]),
        );
      } else {
        addInitStmt(initialSeg, guard, b.block(cloneAst(mountRes.stmts)));
      }
    } else if (step.kind === "resource") {
      const r = comp.resources![step.index];
      const createRes = rewriteInScope(ctx, r.createCode, r.createKind, scope, {
        mode: "mount",
        rowVar: "__r",
        idVar: "__id",
        nextPolicy: "init",
        nextPolicyContext: "useResource create",
        forbidMutableLocalsContext: "useResource()",
        directMountLocals,
        localJsPrefix: prefix,
      });

      const createTrace = traceCallChain(
        r.createCode,
        r.createKind,
        callGraph,
        allReactiveNames,
        allListNames,
        allSetterMap,
      );
      let createCallsMutatingProp = false;
      if (comp.propsParam) {
        const mutatingPropKeys = new Set<string>();
        for (const [pKey, binding] of propBindings) {
          if (binding.mutatesState) mutatingPropKeys.add(pKey);
        }
        createCallsMutatingProp = Boolean(
          findMemberCall(r.createCode, comp.propsParam, mutatingPropKeys),
        );
      }
      const recreateOnHmr =
        createTrace.setterViolations.length > 0 ||
        createTrace.listViolations.length > 0 ||
        createCallsMutatingProp;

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

      const disposeRes = rewriteInScope(ctx, r.disposeBody, "body", scope, {
        mode: "system",
        rowVar: "__r",
        idVar: "__id",
        nextPolicy: "readonly",
        nextPolicyContext: "useResource dispose",
        forbidMutableLocalsContext: "useResource()",
        shadowNames: r.disposeParam ? new Set([r.disposeParam]) : undefined,
        ...(r.disposeAst ? { sourceAst: r.disposeAst } : {}),
      });

      const stableResKey = `${relPrefix}res#${step.index}`;
      const createSig = ctx.hmr
        ? printExpr(
            cloneAst(
              r.createAst ?? parseSnippetWithOxc(r.createCode, r.createKind).ast,
            ),
          )
        : undefined;
      const disposeSig = ctx.hmr
        ? printExpr(
            cloneAst(
              r.disposeAst ?? parseSnippetWithOxc(r.disposeBody, "body").ast,
            ),
          )
        : undefined;

      const fr: FlattenedResource = {
        resIdx,
        colName: resCol,
        guard,
        ...(r.disposeParam ? { disposeParam: r.disposeParam } : {}),
        disposeCode: disposeRes.code,
        disposeStmts: disposeRes.stmts,
        disposeUsesId: disposeRes.usesId,
        stableResKey,
        ...(createSig !== undefined ? { createSig } : {}),
        ...(disposeSig !== undefined ? { disposeSig } : {}),
        recreateOnHmr,
      };
      table.resources.push(fr);
      initialSeg.resources.push(fr);

      const createInitExpr =
        r.createKind === "body"
          ? `(() => { ${createRes.code} })()`
          : createRes.code;
      if (ctx.hmr && !recreateOnHmr) {
        addInitLine(
          initialSeg,
          guard,
          `{
            let __hmrResReused = false;
            if (__hmrSnap) {
              const __hr = __hmrSnap[${JSON.stringify(table.stableKey)}]?.resources?.[${JSON.stringify(stableResKey)}];
              if (__hr && __hr.createSig === ${JSON.stringify(createSig)} && __hr.disposeSig === ${JSON.stringify(disposeSig)} && __r < __hr.values.length && __hr.alive[__r] && !__hr.claimed[__r]) {
                ${table.archVar}.cols.${resCol}[__r] = __hr.values[__r];
                __hr.claimed[__r] = true;
                __hmrResReused = true;
              }
            }
            if (!__hmrResReused) {
              ${table.archVar}.cols.${resCol}[__r] = ${createInitExpr};
            }
          }`,
        );
      } else {
        addInitLine(
          initialSeg,
          guard,
          `${table.archVar}.cols.${resCol}[__r] = ${createInitExpr};`,
        );
      }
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
  const childNameCounts = new Map<string, number>();
  const listNameCounts = new Map<string, number>();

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

      const sysRes = rewriteInScope(ctx, br.testExpr, "expr", scope, {
        mode: "system",
        rowVar: "__r",
        idVar: "__id",
        nextPolicy: "readonly",
        nextPolicyContext: "template condition",
        ...(br.testAst ? { sourceAst: br.testAst } : {}),
      });
      const mountRes = rewriteInScope(ctx, br.testExpr, "expr", scope, {
        mode: "mount",
        rowVar: "__r",
        idVar: "__id",
        nextPolicy: "readonly",
        nextPolicyContext: "template condition",
        directMountLocals,
        localJsPrefix: prefix,
        ...(br.testAst ? { sourceAst: br.testAst } : {}),
      });
      for (const d of sysRes.deps) tables[d.tableIdx].subscribed.add(d.colName);

      const parentGuard = remapGuard(br.parentGuard);
      const fbr: FlattenedBranch = {
        id: globalBranchId,
        tableIdx: table.index,
        segmentIdx: currentSeg.index,
        testSysExpr: sysRes.code,
        testSysAst: sysRes.ast,
        testMountExpr: mountRes.code,
        testMountAst: mountRes.ast,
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
        const sysRes = rewriteInScope(ctx, p.expr, "expr", scope, {
          mode: "system",
          rowVar: "__r",
          idVar: "__id",
          nextPolicy: isEvent ? "callback" : "readonly",
          nextPolicyContext: isEvent ? "event handler" : "template binding",
          branchGuard: hGuard,
          ...(isEvent && ctx.debugLocals ? { debugLocals: true } : {}),
          ...(p.exprAst ? { sourceAst: p.exprAst } : {}),
        });
        const mountRes = rewriteInScope(ctx, p.expr, "expr", scope, {
          mode: "mount",
          rowVar: "__r",
          idVar: "__id",
          nextPolicy: isEvent ? "callback" : "readonly",
          nextPolicyContext: isEvent ? "event handler" : "template binding",
          branchGuard: hGuard,
          directMountLocals,
          localJsPrefix: prefix,
          ...(isEvent && ctx.debugLocals ? { debugLocals: true } : {}),
          ...(p.exprAst ? { sourceAst: p.exprAst } : {}),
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
          sysAst: sysRes.ast,
          mountCode: mountRes.code,
          mountAst: mountRes.ast,
          deps: isEvent ? [] : sysRes.deps,
          ...(p.loc ? { loc: p.loc } : {}),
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
      const childPrefix = `${prefix}c${ctx.nextUid()}_`;
      const childBindings = new Map<string, PropBinding>();
      const childInitInsertAt = getInitBucket(currentSeg, chGuard).length;
      for (const p of ch.props) {
        const pType = childComp.propTypes?.[p.propName];
        const expectedKind = pType?.kind ?? "plain";
        childBindings.set(
          p.propName,
          resolveChildPropBinding(ctx, 
            p.propName,
            p.expr,
            expectedKind,
            pType?.scalarType,
            pType?.recordFields,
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
      const childContexts = resolveProviderChain(ctx, 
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
      const origChildName = childComp.origName ?? childComp.name;
      const childOcc = childNameCounts.get(origChildName) ?? 0;
      childNameCounts.set(origChildName, childOcc + 1);
      const childStablePath = `${curStablePath}/${origChildName}#${childOcc}`;
      currentSeg = expandComponent(
        ctx,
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
        childStablePath,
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
      let childStableKey: string;
      let childOwnerComponent: string;
      let childSourceFile: string | undefined;
      if (loop.partitionMeta) {
        const partCompName = loop.partitionMeta.componentName;
        const partOcc = childNameCounts.get(partCompName) ?? 0;
        childNameCounts.set(partCompName, partOcc + 1);
        childStableKey = `${curStablePath}/${partCompName}#${partOcc}`;
        childOwnerComponent = partCompName;
        childSourceFile = loop.partitionMeta.sourceFile;
      } else {
        const listKey = loop.iterableExpr.trim();
        const listOcc = listNameCounts.get(listKey) ?? 0;
        listNameCounts.set(listKey, listOcc + 1);
        childStableKey = `${curStablePath}/List(${listKey})#${listOcc}`;
        childOwnerComponent = compOrigName;
        childSourceFile = comp.sourceFile;
      }
      const childTable = createTable({
        name: `${table.name}_${prefix}${loop.id}`,
        stableKey: childStableKey,
        ownerComponent: childOwnerComponent,
        ...(childSourceFile ? { sourceFile: childSourceFile } : {}),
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

      const loopContexts = resolveProviderChain(ctx, 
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
        ctx,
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
      const jsName = `${prefix}${localName}`;
      const initVal = info.mutable
        ? `{ get value(){return ${jsName};}, set value(__v){${jsName}=__v;} }`
        : jsName;
      staticFlushLines.push(
        `${table.archVar}.cols.${info.colName}[__r] = ${initVal};`,
      );
    }
  }
  if (staticFlushLines.length > 0) {
    getInitBucket(initialSeg, guard).splice(
      staticFlushInsertAt,
      0,
      ...parseJsStmts(staticFlushLines.join("\n")),
    );
  }

  return currentSeg;
}
