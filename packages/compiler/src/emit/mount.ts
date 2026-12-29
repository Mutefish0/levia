import { branchGenCol, coerceExpr } from "../plan.js";
import type { EmitContext } from "./types.js";
import {
  emitAncestorIdCopies,
  emitGuardCondition,
  emitHostCreate,
} from "./helpers.js";

export function emitMountAndExports(ctx: EmitContext): void {
  const {
    rootComp,
    rootTable,
    tables,
    segments,
    tableDirtyWords,
    segHasDynamicHostProps,
    tableHasGuardedHosts,
    segHasGuardedResources,
    tableMaskWordCounts,
  } = ctx.optimized;
  const { lines, useTemplateFeature, tableHasRowSel, disposeNames } = ctx;
  const { hostTemplateMemberToRootKey } = ctx.templatePlan;

  // 8. Mount function for entry component (synchronous initial mount in exact segment order!)
  const fnArgs = rootComp.propsParam ? rootComp.propsParam : "";
  ctx.pushLine(`export function ${rootComp.name}(${fnArgs}) {`, rootComp.loc);
  lines.push(`  const __rootId = ${rootTable.archVar}.alloc();`);
  lines.push(`  const __rootRow = ${rootTable.archVar}.idToRow[__rootId];`);
  lines.push(`  const __rootGen = ${rootTable.archVar}.gen[__rootId];`);
  for (let w = 0; w < (tableDirtyWords.get(rootTable.index) ?? 0); w++) {
    lines.push(`  ${rootTable.archVar}.cols.__hostDirty${w}[__rootRow] = 0;`);
  }
  if (rootComp.propsParam) {
    const pPrefix = `__static_${rootComp.propsParam}$`;
    for (const colName of rootTable.staticCols) {
      if (colName.startsWith(pPrefix)) {
        const propKey = colName.slice(pPrefix.length);
        lines.push(
          `  ${rootTable.archVar}.cols.${colName}[__rootRow] = ${rootComp.propsParam}.${propKey};`,
        );
      }
    }
  }
  lines.push(`  let __rootHost = null;`);

  // Walk segments in fixed BFS order for initial synchronous mount!
  for (const seg of segments) {
    const t = tables[seg.tableIdx];
    if (!t.isLoop) {
      lines.push(`  {`);
      lines.push(`    const __id = __rootId;`);
      lines.push(`    const __r = __rootRow;`);
      lines.push(`    const __myGen = __rootGen;`);
      lines.push(`    const cols = ${t.archVar}.cols;`);
      for (const l of seg.initLines) lines.push(`    ${l}`);
      for (const bid of seg.branchIds) {
        const br = t.branches.find((b) => b.id === bid)!;
        const pCond = emitGuardCondition(t, br.parentGuard);
        lines.push(
          `    cols.${br.id}[__r] = (${pCond}) ? ((${br.testMountExpr}) ? 1 : ${br.hasAlternate ? 2 : 0}) : 0;`,
        );
        lines.push(`    cols.${br.id}__prev[__r] = cols.${br.id}[__r];`);
        const bInit = seg.branchInitLines.get(bid);
        if (bInit && bInit.then.length > 0) {
          lines.push(`    if (cols.${br.id}[__r] === 1) {`);
          for (const l of bInit.then) lines.push(`      ${l}`);
          lines.push(`    }`);
        }
        if (bInit && bInit.else.length > 0) {
          lines.push(`    if (cols.${br.id}[__r] === 2) {`);
          for (const l of bInit.else) lines.push(`      ${l}`);
          lines.push(`    }`);
        }
      }
      for (const h of seg.hosts) {
        if (useTemplateFeature && hostTemplateMemberToRootKey.has(`${t.index}:${h.colName}`)) continue;
        if (!h.guard) {
          lines.push(`    {`);
          emitHostCreate(ctx, t, h, "mount", "      ", undefined, ctx.pushLine);
          lines.push(`      if (__rootHost === null) __rootHost = ${t.archVar}.cols.${h.colName}[__r];`);
          lines.push(`    }`);
        } else {
          lines.push(`    if (cols.${h.guard.branchId}[__r] === ${h.guard.state}) {`);
          emitHostCreate(ctx, t, h, "mount", "      ", undefined, ctx.pushLine);
          lines.push(`    } else {`);
          lines.push(`      cols.${h.colName}[__r] = null;`);
          lines.push(`    }`);
        }
      }
      lines.push(`  }`);
    } else {
      const isFirstSegOfTable = t.segmentIndices[0] === seg.index;
      const isLastSegOfTable =
        t.segmentIndices[t.segmentIndices.length - 1] === seg.index;
      const ownerTable = tables[t.listOwnerTableIdx!];

      if (isFirstSegOfTable) {
        // Allocate initial entities for every alive parent row (respecting optional loopGuard)
        lines.push(`  for (let __pr = 0; __pr < ${ownerTable.archVar}.count; __pr++) {`);
        if (t.loopGuard) {
          lines.push(
            `    if (${ownerTable.archVar}.cols.${t.loopGuard.branchId}[__pr] !== ${t.loopGuard.state}) continue;`,
          );
        }
        lines.push(`    const __pid = ${ownerTable.archVar}.rowToId[__pr];`);
        lines.push(`    const __lst = ${ownerTable.archVar}.cols.${t.listColName}[__pr];`);
        lines.push(`    if (!__lst) continue;`);
        if (t.hasListIndex) {
          lines.push(`    let __idx = 0;`);
        }
        lines.push(`    for (const __item of __lst) {`);
        lines.push(`      const __id = ${t.archVar}.alloc();`);
        lines.push(`      const __r = ${t.archVar}.idToRow[__id];`);
        lines.push(`      ${t.name}_itemToEntity.set(__item.id, __id);`);
        lines.push(`      ${t.archVar}.cols.__parentId[__r] = __pid;`);
        for (const copyLine of emitAncestorIdCopies(ctx, t, ownerTable, "__r", "__pr", "      ")) {
          lines.push(copyLine);
        }
        lines.push(`      ${t.archVar}.cols.__listItemId[__r] = __item.id;`);
        if (t.hasListIndex) {
          lines.push(`      ${t.archVar}.cols.__listIndex[__r] = __idx++;`);
        }
        for (const f of t.itemFields ?? []) {
          const coerced = coerceExpr(f.type, `__item.${f.name}`);
          lines.push(`      ${t.archVar}.cols.__item_${f.name}[__r] = ${coerced};`);
        }
        for (let w = 0; w < (tableDirtyWords.get(t.index) ?? 0); w++) {
          lines.push(`      ${t.archVar}.cols.__hostDirty${w}[__r] = 0;`);
        }
        lines.push(`      ${t.archVar}.cols.__state[__r] = 1;`);
        lines.push(`    }`);
        lines.push(`  }`);
      }

      // Run this segment's init & host creation for all rows of this loop table
      lines.push(`  for (let __r = 0; __r < ${t.archVar}.count; __r++) {`);
      lines.push(`    const __id = ${t.archVar}.rowToId[__r];`);
      lines.push(`    const __myGen = ${t.archVar}.gen[__id];`);
      lines.push(`    const cols = ${t.archVar}.cols;`);
      for (const l of seg.initLines) lines.push(`    ${l}`);
      for (const bid of seg.branchIds) {
        const br = t.branches.find((b) => b.id === bid)!;
        const pCond = emitGuardCondition(t, br.parentGuard);
        lines.push(
          `    cols.${br.id}[__r] = (${pCond}) ? ((${br.testMountExpr}) ? 1 : ${br.hasAlternate ? 2 : 0}) : 0;`,
        );
        lines.push(`    cols.${br.id}__prev[__r] = cols.${br.id}[__r];`);
        const bInit = seg.branchInitLines.get(bid);
        if (bInit && bInit.then.length > 0) {
          lines.push(`    if (cols.${br.id}[__r] === 1) {`);
          for (const l of bInit.then) lines.push(`      ${l}`);
          lines.push(`    }`);
        }
        if (bInit && bInit.else.length > 0) {
          lines.push(`    if (cols.${br.id}[__r] === 2) {`);
          for (const l of bInit.else) lines.push(`      ${l}`);
          lines.push(`    }`);
        }
      }
      for (const h of seg.hosts) {
        if (useTemplateFeature && hostTemplateMemberToRootKey.has(`${t.index}:${h.colName}`)) continue;
        if (!h.guard) {
          lines.push(`    {`);
          lines.push(...emitHostCreate(ctx, t, h, "mount", "      "));
          lines.push(`    }`);
        } else {
          lines.push(`    if (cols.${h.guard.branchId}[__r] === ${h.guard.state}) {`);
          lines.push(...emitHostCreate(ctx, t, h, "mount", "      "));
          lines.push(`    } else {`);
          lines.push(`      cols.${h.colName}[__r] = null;`);
          lines.push(`    }`);
        }
      }
      if (isLastSegOfTable) {
        lines.push(`    cols.__state[__r] = 2;`);
      }
      lines.push(`  }`);
    }
  }

  lines.push(`  ${rootTable.archVar}.cols.__state[__rootRow] = 2;`);
  lines.push(`  registerRootUnmount(() => ${rootComp.name}_unmount(__rootId));`);
  lines.push(`  return __rootHost;`);
  lines.push(`}`);
  lines.push("");

  // Unmount helper for root component
  lines.push(`export function ${rootComp.name}_unmount(id) {`);
  lines.push(`  if (${rootTable.archVar}.alive[id] === 0) return;`);
  lines.push(`  ${rootTable.archVar}.cols.__state[${rootTable.archVar}.idToRow[id]] = 3;`);
  lines.push(`  ${rootTable.name}_hasLifecycle = true;`);
  lines.push(`  scheduleFlush();`);
  lines.push(`}`);
  lines.push("");

  // Dispose helper
  lines.push(`export function ${rootComp.name}_dispose() {`);
  for (const d of disposeNames) lines.push(`  ${d}();`);
  for (const t of tables) {
    lines.push(`  ${t.archVar}.reset();`);
    lines.push(`  ${t.name}_hasLifecycle = false;`);
    const wordCounts = tableMaskWordCounts.get(t.index)!;
    for (let w = 0; w < wordCounts.baseWords; w++) {
      lines.push(`  ${t.name}_stagedColMask${w} = 0;`);
    }
    for (let w = 0; w < wordCounts.totalWords; w++) {
      lines.push(`  ${t.name}_deltaColMask${w} = 0;`);
      lines.push(`  ${t.name}_prevDeltaColMask${w} = 0;`);
    }
    if (tableHasRowSel(t)) {
      lines.push(`  ${t.name}_stagedSel.clear();`);
      lines.push(`  ${t.name}_deltaSel.clear();`);
    }
    if (tableHasGuardedHosts.get(t.index)) {
      lines.push(`  ${t.name}_pendingRemoveHosts.length = 0;`);
    }
    for (const segIdx of t.segmentIndices) {
      if (segHasDynamicHostProps.get(segIdx)) {
        lines.push(`  ${segments[segIdx].name}_hasHostDirty = false;`);
        if (t.isLoop) {
          lines.push(`  ${segments[segIdx].name}_sinkSel.clear();`);
        }
      }
      if (segHasGuardedResources.get(segIdx)) {
        lines.push(`  ${segments[segIdx].name}_pendingResources.length = 0;`);
      }
    }
    if (t.isLoop) {
      lines.push(`  ${t.name}_itemToEntity.clear();`);
      if (t.hosts.some((h) => !h.parentHostCol)) {
        lines.push(`  ${t.name}_pendingSwaps.length = 0;`);
      }
    }
  }
  lines.push(`}`);
}
