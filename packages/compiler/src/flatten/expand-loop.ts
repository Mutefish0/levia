import type { AtomicType } from "levia-js";
import { b, cloneAst } from "../ast-builder.js";
import type { ForLoopIR, HostGuardIR } from "../ir.js";
import type { buildCallGraph } from "../call-graph.js";
import type {
  FlattenedBranch,
  FlattenedHost,
  FlattenedHostProp,
  PropBinding,
  SystemSegment,
  TableSpec,
} from "../plan.js";
import {
  addInitStmt,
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
import { expandComponent } from "./expand-component.js";

export function expandLoopBody(
  ctx: FlattenContext,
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
  const { compMap, tables, createTable, createSegment } = ctx;
  const loopChildNameCounts = new Map<string, number>();
  const loopListNameCounts = new Map<string, number>();
  const loopLocalLists = new Map(parentScope.localLists);
  for (const l of loop.lists ?? []) {
    const colName = `__list_${l.name}`;
    childTable.lists.set(colName, { colName, decl: l });
    loopLocalLists.set(l.name, { tableIdx: childTable.index, colName, decl: l });
  }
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
    localRecords: parentScope.localRecords,
    localSetters: parentScope.localSetters,
    localRecordSetters: parentScope.localRecordSetters,
    localLists: loopLocalLists,
    localResources: parentScope.localResources,
    localStatics: parentScope.localStatics,
    loopItem: {
      itemName: loop.itemName,
      ...(loop.indexName ? { indexName: loop.indexName } : {}),
      fields: fieldMap,
    },
  };

  for (const l of loop.lists ?? []) {
    const colName = `__list_${l.name}`;
    const fieldsAst = b.arr(
      l.fields.map((f) =>
        b.obj([
          ["name", b.lit(f.name)],
          ["type", b.lit(f.type)],
        ]),
      ),
    );
    let initArgAst = b.id("undefined");
    if (l.initialItemsExpr !== undefined) {
      const res = rewriteInScope(ctx, l.initialItemsExpr, "expr", loopScope, {
        mode: "mount",
        rowVar: "__r",
        idVar: "__id",
        nextPolicy: "init",
      });
      initArgAst = cloneAst(res.ast);
    }
    addInitStmt(
      childSeg,
      undefined,
      b.exprStmt(
        b.assign(
          b.idx(b.memberChain(childTable.archVar, "cols", colName), "__r"),
          b.call("createList", [fieldsAst, initArgAst]),
        ),
      ),
    );
    childSeg.initializedLists.add(colName);
  }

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

      const sysRes = rewriteInScope(ctx, br.testExpr, "expr", loopScope, {
        mode: "system",
        rowVar: "__r",
        idVar: "__id",
        nextPolicy: "readonly",
        nextPolicyContext: "template condition",
        ...(br.testAst ? { sourceAst: br.testAst } : {}),
      });
      for (const d of sysRes.deps) tables[d.tableIdx].subscribed.add(d.colName);

      const parentGuard = remapGuard(br.parentGuard);
      const fbr: FlattenedBranch = {
        id: globalBranchId,
        tableIdx: childTable.index,
        segmentIdx: curSeg.index,
        testSysExpr: sysRes.code,
        testSysAst: sysRes.ast,
        testMountExpr: sysRes.code,
        testMountAst: sysRes.ast,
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
        const sysRes = rewriteInScope(ctx, p.expr, "expr", loopScope, {
          mode: "system",
          rowVar: "__r",
          idVar: "__id",
          nextPolicy: isEvent ? "callback" : "readonly",
          nextPolicyContext: isEvent ? "event handler" : "template binding",
          branchGuard: hGuard,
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
          mountCode: sysRes.code,
          mountAst: sysRes.ast,
          deps: isEvent ? [] : sysRes.deps,
          ...(p.loc ? { loc: p.loc } : {}),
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
      const childPrefix = `c${ctx.nextUid()}_`;
      const origChildName = childComp.origName ?? childComp.name;
      let childStablePath: string;
      if (loop.partitionMeta) {
        childStablePath = childTable.stableKey;
      } else {
        const occ = loopChildNameCounts.get(origChildName) ?? 0;
        loopChildNameCounts.set(origChildName, occ + 1);
        childStablePath = `${childTable.stableKey}/${origChildName}#${occ}`;
      }
      const childBindings = new Map<string, PropBinding>();
      const childInitInsertAt = getInitBucket(curSeg, chGuard).length;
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
      const childContexts = resolveProviderChain(ctx, 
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
        ctx,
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
        childStablePath,
      );
    } else if (item.kind === "for") {
      const nestedLoop = loop.loops![item.index];
      const listInfo = loopLocalLists.get(nestedLoop.iterableExpr.trim());
      if (!listInfo) {
        throw new Error(
          `[Levia] <List of={${nestedLoop.iterableExpr}}> must iterate over a useList() handle.`,
        );
      }
      const nestedGuard = remapGuard(nestedLoop.guard);
      let nestedStableKey: string;
      let nestedOwnerComponent: string;
      let nestedSourceFile: string | undefined;
      if (nestedLoop.partitionMeta) {
        const partCompName = nestedLoop.partitionMeta.componentName;
        const partOcc = loopChildNameCounts.get(partCompName) ?? 0;
        loopChildNameCounts.set(partCompName, partOcc + 1);
        nestedStableKey = `${childTable.stableKey}/${partCompName}#${partOcc}`;
        nestedOwnerComponent = partCompName;
        nestedSourceFile = nestedLoop.partitionMeta.sourceFile;
      } else {
        const listKey = nestedLoop.iterableExpr.trim();
        const listOcc = loopListNameCounts.get(listKey) ?? 0;
        loopListNameCounts.set(listKey, listOcc + 1);
        nestedStableKey = `${childTable.stableKey}/List(${listKey})#${listOcc}`;
        nestedOwnerComponent = childTable.ownerComponent;
        nestedSourceFile = childTable.sourceFile;
      }

      const nestedTable = createTable({
        name: `${childTable.name}_${nestedLoop.id}`,
        stableKey: nestedStableKey,
        ownerComponent: nestedOwnerComponent,
        ...(nestedSourceFile ? { sourceFile: nestedSourceFile } : {}),
        isLoop: true,
        parentTableIdx: childTable.index,
        listColName: listInfo.colName,
        listOwnerTableIdx: listInfo.tableIdx,
        loopGuard: nestedGuard,
        parentHostCol: nestedLoop.parentHostId,
        itemFields: listInfo.decl.fields,
        ...(nestedLoop.indexName ? { hasListIndex: true } : {}),
      });
      const nestedSeg = createSegment(nestedTable, "loop");
      const nestedFieldMap = new Map<string, AtomicType>();
      for (const f of listInfo.decl.fields) nestedFieldMap.set(f.name, f.type);

      const nestedContexts = resolveProviderChain(
        ctx,
        nestedLoop.providerId,
        loop.providers,
        activeContexts,
        loopScope,
        parentCallGraph,
        parentReactiveNames,
        parentListNames,
        {
          table: childTable,
          seg: curSeg,
          guard: nestedGuard,
          childPrefix: `${nestedLoop.id}_`,
          insertAt: getInitBucket(curSeg, nestedGuard).length,
        },
      );

      expandLoopBody(
        ctx,
        nestedLoop,
        nestedTable,
        nestedSeg,
        loopScope,
        nestedFieldMap,
        parentCallGraph,
        parentReactiveNames,
        parentListNames,
        ancestors,
        pendingLoopsOut,
        nestedContexts,
      );

      curSeg = createSegment(childTable, `after_${nestedLoop.id}`);
    }
  }
}
