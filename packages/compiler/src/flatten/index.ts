import type { ComponentIR, ContextDeclIR, ForLoopIR } from "../ir.js";
import { parseJsStmts } from "../ast-builder.js";
import { formatColRead, type FlattenedProgram } from "../plan.js";
import {
  createFlattenContext,
  type PendingLoopExpansion,
} from "./context.js";
import { expandComponent } from "./expand-component.js";

export function flattenProgram(
  components: ComponentIR[],
  entryName?: string,
  contextDecls: readonly ContextDeclIR[] = [],
  opts?: { debugLocals?: boolean; hmr?: boolean },
): FlattenedProgram {
  if (components.length === 0) {
    throw new Error("[Levia] No components provided to compileProgram.");
  }

  const ctx = createFlattenContext(components, contextDecls, opts);

  // Entry component: explicit name, or first component not referenced only as a child
  const childNames = new Set<string>();
  function markChildren(ir: ComponentIR | ForLoopIR): void {
    for (const ch of ir.children ?? []) childNames.add(ch.componentName);
    for (const lp of ir.loops ?? []) markChildren(lp);
  }
  for (const c of components) markChildren(c);

  const rootComp =
    (entryName ? ctx.compMap.get(entryName) : undefined) ??
    components.find((c) => !childNames.has(c.name)) ??
    components[components.length - 1];

  const rootOrigName = rootComp.origName ?? rootComp.name;
  const rootTable = ctx.createTable({
    name: rootComp.name,
    stableKey: rootOrigName,
    ownerComponent: rootOrigName,
    ...(rootComp.sourceFile ? { sourceFile: rootComp.sourceFile } : {}),
    isLoop: false,
  });
  const rootSeg0 = ctx.createSegment(rootTable, "0");
  const pendingLoops: PendingLoopExpansion[] = [];

  expandComponent(
    ctx,
    rootComp,
    rootTable,
    rootSeg0,
    "",
    new Map(),
    undefined,
    new Set(),
    pendingLoops,
    new Map(),
    undefined,
    undefined,
    rootOrigName,
  );

  // Splice per-row cached setter initializations ONLY for setters that actually escaped as values
  for (let i = ctx.setterInitHooks.length - 1; i >= 0; i--) {
    const h = ctx.setterInitHooks[i];
    const setterCol = `__setter_${h.colName}`;
    if (h.table.staticCols.has(setterCol)) {
      h.bucket.splice(
        h.insertAt,
        0,
        ...parseJsStmts(
          `${h.table.archVar}.cols.${setterCol}[__r] = (__v) => typeof __v === "function" ? ${h.table.name}_update_${h.colName}(__id, __myGen, __v) : ${h.table.name}_set_${h.colName}(__id, __myGen, __v);`,
        ),
      );
    }
  }
  for (let i = ctx.recordSetterInitHooks.length - 1; i >= 0; i--) {
    const h = ctx.recordSetterInitHooks[i];
    const setterCol = `__setter_${h.recColName}`;
    if (h.table.staticCols.has(setterCol)) {
      h.bucket.splice(
        h.insertAt,
        0,
        ...parseJsStmts(
          `${h.table.archVar}.cols.${setterCol}[__r] = (__v) => typeof __v === "function" ? ${h.table.name}_update_rec_${h.recColName}(__id, __myGen, __v) : ${h.table.name}_set_rec_${h.recColName}(__id, __myGen, __v);`,
        ),
      );
    }
  }
  // Splice per-row reusable plain object initializations ONLY for records that actually escaped as whole objects
  for (let i = ctx.recordInitHooks.length - 1; i >= 0; i--) {
    const h = ctx.recordInitHooks[i];
    if (h.table.escapedRecords.has(h.recColName)) {
      const recCol = `__rec_${h.recColName}`;
      const propsInit = h.fields
        .map(
          (f) =>
            `${f.fieldName}: ${formatColRead(`${h.table.archVar}.cols.${f.colName}[__r]`, f.type)}`,
        )
        .join(", ");
      h.bucket.splice(
        h.insertAt,
        0,
        ...parseJsStmts(`${h.table.archVar}.cols.${recCol}[__r] = { ${propsInit} };`),
      );
    }
  }

  // Compute DOM anchor host for each <For> table and guarded <If> host
  for (const t of ctx.tables) {
    for (let i = 0; i < t.hosts.length; i++) {
      const h = t.hosts[i];
      if (!h.guard) continue;
      const nextStatic = t.hosts
        .slice(i + 1)
        .find((c) => !c.guard && c.parentHostCol === h.parentHostCol);
      if (nextStatic) h.nextSiblingHostCol = nextStatic.colName;
    }
    if (!t.isLoop || t.parentTableIdx === undefined) continue;
    const parentT = ctx.tables[t.parentTableIdx];
    const firstLoopSegIdx = t.segmentIndices[0];
    for (const pSegIdx of parentT.segmentIndices) {
      if (pSegIdx <= firstLoopSegIdx) continue;
      const pSeg = ctx.segments[pSegIdx];
      const anchor = pSeg.hosts.find(
        (h) => !h.guard && h.parentHostCol === t.parentHostCol,
      );
      if (anchor) {
        t.anchorHostCol = anchor.colName;
        break;
      }
    }
  }

  return { rootComp, rootTable, tables: ctx.tables, segments: ctx.segments };
}
