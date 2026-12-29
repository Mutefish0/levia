import {
  branchGenCol,
  formatColRead,
  hoistLoopAccesses,
  type FlattenedHost,
  type FlattenedHostProp,
  type TableSpec,
} from "../plan.js";
import type { EmitContext } from "./types.js";
import {
  emitCommittedDiff,
  emitCommittedWrite,
  emitGuardCondition,
  emitHostCreate,
} from "./helpers.js";

export function emitSinksAndLifecycle(ctx: EmitContext): void {
  const {
    tables,
    segments,
    tableDirtyWords,
    tableDirtyWordPropCount,
    tableDirtyWordHostCount,
    segHasDynamicHostProps,
    tableHasGuardedHosts,
    segHasGuardedResources,
  } = ctx.optimized;
  const {
    backend,
    backendCtx,
    lines,
    useTemplateFeature,
    tableHasRowSel,
    segHasSinkSel,
    disposeNames,
  } = ctx;
  const {
    hostHasTableCol,
    hostTemplatesByRootKey,
    hostTemplateMemberToRootKey,
    tableClearContainerMeta,
  } = ctx.templatePlan;

  // 5. Stage 4a: registerSink (Convergent External Sink Projection: drain pendingRemoveHosts + O(1) skip + committed dedup)
  const emittedPendingHostDrain = new Set<number>();
  for (const seg of segments) {
    const t = tables[seg.tableIdx];
    const hasPendingDrain =
      Boolean(tableHasGuardedHosts.get(t.index)) && !emittedPendingHostDrain.has(t.index);
    if (seg.hosts.length === 0 && !hasPendingDrain) continue;
    if (hasPendingDrain) emittedPendingHostDrain.add(t.index);

    const dName = `__dispose_sink_${seg.index}`;
    disposeNames.push(dName);

    const segTracksHostDirty = Boolean(segHasDynamicHostProps.get(seg.index));

    lines.push(`const ${dName} = registerSink(() => {`);
    if (hasPendingDrain) {
      lines.push(`  if (${t.name}_pendingRemoveHosts.length > 0) {`);
      lines.push(`    for (let __i = 0; __i < ${t.name}_pendingRemoveHosts.length; __i++) {`);
      lines.push(`      ${backend.emitRemoveHost(backendCtx, `${t.name}_pendingRemoveHosts[__i]`)}`);
      lines.push(`    }`);
      lines.push(`    ${t.name}_pendingRemoveHosts.length = 0;`);
      lines.push(`  }`);
    }
    if (seg.hosts.length === 0) {
      lines.push(`});`);
      lines.push("");
      continue;
    }
    lines.push(`  const count = ${t.archVar}.count;`);
    lines.push(`  if (count === 0) return;`);
    if (segTracksHostDirty) {
      lines.push(`  if (!${t.name}_hasLifecycle && !${seg.name}_hasHostDirty) return;`);
      lines.push(`  ${seg.name}_hasHostDirty = false;`);
    } else {
      lines.push(`  if (!${t.name}_hasLifecycle) return;`);
    }
    const emitDynamicPropCommits = (
      targetLines: string[],
      h: FlattenedHost,
      indent: string,
    ) => {
      const byWord = new Map<string, FlattenedHostProp[]>();
      for (const p of h.props) {
        if (!p.dynamicMeta) continue;
        const list = byWord.get(p.dynamicMeta.dirtyColName) ?? [];
        list.push(p);
        byWord.set(p.dynamicMeta.dirtyColName, list);
      }
      for (const [dCol, propsInWord] of byWord) {
        const wordKey = `${t.index}:${dCol}`;
        const exclusiveHost = (tableDirtyWordHostCount.get(wordKey)?.size ?? 0) === 1;
        const singleBitWord = tableDirtyWordPropCount.get(wordKey) === 1;
        let hostMask = 0;
        for (const p of propsInWord) hostMask |= p.dynamicMeta!.bitMask;

        if (singleBitWord && propsInWord.length === 1) {
          const p = propsInWord[0];
          const m = p.dynamicMeta!;
          const vVar = `__v${m.propIdx}`;
          targetLines.push(`${indent}if (${t.archVar}.cols.${dCol}[__r] !== 0) {`);
          targetLines.push(`${indent}  ${t.archVar}.cols.${dCol}[__r] = 0;`);
          targetLines.push(`${indent}  const ${vVar} = ${p.sysCode};`);
          targetLines.push(
            `${indent}  if (${emitCommittedDiff(t, m, vVar)}) { ${emitCommittedWrite(t, m, vVar)} ${backend.emitSetProp(backendCtx, { hostExpr: `${t.archVar}.cols.${h.colName}[__r]`, tag: h.tag, propName: p.propName, valueExpr: vVar, isEvent: p.isEvent, phase: "update" })} }`,
          );
          targetLines.push(`${indent}}`);
          continue;
        }

        const hdVar = `__hd_${h.colName}_${dCol}`;
        targetLines.push(
          exclusiveHost
            ? `${indent}const ${hdVar} = ${t.archVar}.cols.${dCol}[__r];`
            : `${indent}const ${hdVar} = ${t.archVar}.cols.${dCol}[__r] & ${hostMask};`,
        );
        targetLines.push(`${indent}if (${hdVar} !== 0) {`);
        targetLines.push(
          exclusiveHost
            ? `${indent}  ${t.archVar}.cols.${dCol}[__r] = 0;`
            : `${indent}  ${t.archVar}.cols.${dCol}[__r] &= ~${hostMask};`,
        );
        for (const p of propsInWord) {
          const m = p.dynamicMeta!;
          const vVar = `__v${m.propIdx}`;
          targetLines.push(`${indent}  if ((${hdVar} & ${m.bitMask}) !== 0) {`);
          targetLines.push(`${indent}    const ${vVar} = ${p.sysCode};`);
          targetLines.push(
            `${indent}    if (${emitCommittedDiff(t, m, vVar)}) { ${emitCommittedWrite(t, m, vVar)} ${backend.emitSetProp(backendCtx, { hostExpr: `${t.archVar}.cols.${h.colName}[__r]`, tag: h.tag, propName: p.propName, valueExpr: vVar, isEvent: p.isEvent, phase: "update" })} }`,
          );
          targetLines.push(`${indent}  }`);
        }
        targetLines.push(`${indent}}`);
      }
    };

    // Fast steady-state commit path when !hasLifecycle and all dynamic hosts are unguarded!
    const allSegHostsUnguarded = seg.hosts.every((h) => !h.guard);
    const useSinkSel = segHasSinkSel(seg);
    if (segTracksHostDirty && allSegHostsUnguarded) {
      const fastCommitBody: string[] = [];
      fastCommitBody.push(`    for (let __r = 0; __r < count; __r++) {`);
      for (const h of seg.hosts) {
        if (h.props.some((p) => Boolean(p.dynamicMeta))) {
          emitDynamicPropCommits(fastCommitBody, h, "      ");
        }
      }
      fastCommitBody.push(`    }`);
      const hoistedFast = hoistLoopAccesses(fastCommitBody, "    ");
      lines.push(`  if (!${t.name}_hasLifecycle) {`);
      if (useSinkSel) {
        const sparseCommitBody: string[] = [];
        sparseCommitBody.push(`      for (let __si = 0; __si < __sCnt; __si++) {`);
        sparseCommitBody.push(`        const __r = __sRows[__si];`);
        for (const h of seg.hosts) {
          if (h.props.some((p) => Boolean(p.dynamicMeta))) {
            emitDynamicPropCommits(sparseCommitBody, h, "        ");
          }
        }
        sparseCommitBody.push(`      }`);
        const hoistedSparse = hoistLoopAccesses(sparseCommitBody, "      ");
        lines.push(`    if (!${seg.name}_sinkSel.all) {`);
        lines.push(`      const __sRows = ${seg.name}_sinkSel.rows;`);
        lines.push(`      const __sCnt = ${seg.name}_sinkSel.count;`);
        lines.push(...hoistedSparse.decls);
        lines.push(...hoistedSparse.body);
        lines.push(`      ${seg.name}_sinkSel.clear();`);
        lines.push(`      return;`);
        lines.push(`    }`);
      }
      lines.push(...hoistedFast.decls);
      lines.push(...hoistedFast.body);
      if (useSinkSel) {
        lines.push(`    ${seg.name}_sinkSel.clear();`);
      }
      lines.push(`    return;`);
      lines.push(`  }`);
    }

    lines.push(`  const cols = ${t.archVar}.cols;`);
    lines.push(`  const col___state = cols.__state;`);
    const commitNeedsId = seg.hosts.some((h) =>
      h.props.some((p) => p.sysCode.includes("__id") || p.sysCode.includes("__myGen")),
    );
    if (commitNeedsId) {
      lines.push(`  const __rowToId = ${t.archVar}.rowToId;`);
      lines.push(`  const __gen = ${t.archVar}.gen;`);
    }
    const clearMeta =
      seg.index === t.segmentIndices[0]
        ? tableClearContainerMeta.get(t.index)
        : undefined;
    if (clearMeta) {
      const pTable = tables[clearMeta.parentTableIdx];
      const rCol0 = clearMeta.rootHostCols[0];
      lines.push(`  let __clearedAll = false;`);
      lines.push(`  if (${pTable.archVar}.count === 1) {`);
      lines.push(`    let __hasDel = false;`);
      lines.push(`    let __allMountedDel = true;`);
      lines.push(`    for (let __r = 0; __r < count; __r++) {`);
      lines.push(`      if (col___state[__r] === 3) { __hasDel = true; }`);
      lines.push(`      else if (cols.${rCol0}[__r] !== null) { __allMountedDel = false; break; }`);
      lines.push(`    }`);
      lines.push(`    if (__hasDel && __allMountedDel) {`);
      lines.push(`      const __pHost = ${pTable.archVar}.cols.${clearMeta.parentHostCol}[0];`);
      lines.push(`      if (__pHost !== null) { ${backend.emitClearChildren!(backendCtx, "__pHost")} }`);
      lines.push(`      __clearedAll = true;`);
      lines.push(`    }`);
      lines.push(`  }`);
    }
    const batchPlan =
      backend.planCommitBatch?.(backendCtx, {
        scopeId: seg.name,
        isLoop: t.isLoop,
        hasDynamicOrder: Boolean(tableHasGuardedHosts.get(t.index)),
      }) ?? null;
    if (batchPlan) {
      lines.push(...batchPlan.beforeLoop);
    }
    const commitLoopLines: string[] = [];
    commitLoopLines.push(`  for (let __r = 0; __r < count; __r++) {`);
    if (commitNeedsId) {
      commitLoopLines.push(`    const __id = __rowToId[__r];`);
      commitLoopLines.push(`    const __myGen = __gen[__id];`);
    }
    commitLoopLines.push(`    if (col___state[__r] === 3) {`);
    if (clearMeta) {
      commitLoopLines.push(`      if (!__clearedAll) {`);
    }
    const delIndent = clearMeta ? "        " : "      ";
    if (batchPlan?.flushStmt) {
      commitLoopLines.push(`${delIndent}${batchPlan.flushStmt}`);
    }
    for (const h of seg.hosts) {
      if (!hostHasTableCol(t.index, h.colName)) continue;
      if (useTemplateFeature && hostTemplateMemberToRootKey.has(`${t.index}:${h.colName}`)) {
        commitLoopLines.push(`${delIndent}${t.archVar}.cols.${h.colName}[__r] = null;`);
      } else {
        commitLoopLines.push(`${delIndent}if (${t.archVar}.cols.${h.colName}[__r] !== null) { ${backend.emitRemoveHost(backendCtx, `${t.archVar}.cols.${h.colName}[__r]`)} ${t.archVar}.cols.${h.colName}[__r] = null; }`);
      }
    }
    if (clearMeta) {
      commitLoopLines.push(`      }`);
    }
    commitLoopLines.push(`      continue;`);
    commitLoopLines.push(`    }`);

    for (const h of seg.hosts) {
      const isTmplMember =
        useTemplateFeature && hostTemplateMemberToRootKey.has(`${t.index}:${h.colName}`);
      if (isTmplMember) {
        if (h.props.some((p) => Boolean(p.dynamicMeta))) {
          commitLoopLines.push(`    if (${t.archVar}.cols.${h.colName}[__r] !== null) {`);
          emitDynamicPropCommits(commitLoopLines, h, "      ");
          commitLoopLines.push(`    }`);
        }
        continue;
      }
      if (!h.guard) {
        commitLoopLines.push(`    if (${t.archVar}.cols.${h.colName}[__r] === null) {`);
        commitLoopLines.push(...emitHostCreate(ctx, t, h, "commit", "      ", batchPlan?.batchVar));
        if (h.props.some((p) => Boolean(p.dynamicMeta))) {
          commitLoopLines.push(`    } else {`);
          emitDynamicPropCommits(commitLoopLines, h, "      ");
        }
        commitLoopLines.push(`    }`);
      } else {
        const brId = h.guard.branchId;
        const st = h.guard.state;
        const tmplForRoot = hostTemplatesByRootKey.get(`${t.index}:${h.colName}`);
        commitLoopLines.push(`    if (cols.${brId}[__r] === ${st}) {`);
        commitLoopLines.push(`      if (${t.archVar}.cols.${h.colName}[__r] === null) {`);
        commitLoopLines.push(...emitHostCreate(ctx, t, h, "commit", "        ", batchPlan?.batchVar));
        if (h.props.some((p) => Boolean(p.dynamicMeta))) {
          commitLoopLines.push(`      } else {`);
          emitDynamicPropCommits(commitLoopLines, h, "        ");
        }
        commitLoopLines.push(`      }`);
        commitLoopLines.push(`    } else if (${t.archVar}.cols.${h.colName}[__r] !== null) {`);
        if (batchPlan?.flushStmt) {
          commitLoopLines.push(`      ${batchPlan.flushStmt}`);
        }
        commitLoopLines.push(`      ${backend.emitRemoveHost(backendCtx, `${t.archVar}.cols.${h.colName}[__r]`)}`);
        commitLoopLines.push(`      ${t.archVar}.cols.${h.colName}[__r] = null;`);
        if (tmplForRoot) {
          for (const ns of tmplForRoot.nodes) {
            if (ns.host.colName !== h.colName && ns.needsCol) {
              commitLoopLines.push(`      ${t.archVar}.cols.${ns.host.colName}[__r] = null;`);
            }
          }
        }
        commitLoopLines.push(`    }`);
      }
    }

    commitLoopLines.push(`  }`);
    const hoistedCommit = hoistLoopAccesses(commitLoopLines);
    lines.push(...hoistedCommit.decls);
    lines.push(...hoistedCommit.body);
    if (batchPlan) {
      lines.push(...batchPlan.afterLoop);
    }
    if (useSinkSel) {
      lines.push(`  ${seg.name}_sinkSel.clear();`);
    }
    const topLevelSwapHosts =
      t.isLoop && seg.index === t.segmentIndices[0] && backend.emitSwapHosts
        ? t.hosts.filter((h) => !h.parentHostCol)
        : [];
    if (topLevelSwapHosts.length > 0) {
      lines.push(`  if (${t.name}_pendingSwaps.length > 0) {`);
      lines.push(`    for (let __i = 0; __i < ${t.name}_pendingSwaps.length; __i += 2) {`);
      lines.push(`      const __eA = ${t.name}_pendingSwaps[__i];`);
      lines.push(`      const __eB = ${t.name}_pendingSwaps[__i + 1];`);
      lines.push(`      if (${t.archVar}.alive[__eA] !== 0 && ${t.archVar}.alive[__eB] !== 0) {`);
      lines.push(`        const __rA = ${t.archVar}.idToRow[__eA];`);
      lines.push(`        const __rB = ${t.archVar}.idToRow[__eB];`);
      lines.push(`        if (cols.__state[__rA] === 2 && cols.__state[__rB] === 2) {`);
      for (const h of topLevelSwapHosts) {
        lines.push(`          if (cols.${h.colName}[__rA] !== null && cols.${h.colName}[__rB] !== null) ${backend.emitSwapHosts!(backendCtx, `cols.${h.colName}[__rA]`, `cols.${h.colName}[__rB]`)}`);
      }
      lines.push(`        }`);
      lines.push(`      }`);
      lines.push(`    }`);
      lines.push(`    ${t.name}_pendingSwaps.length = 0;`);
      lines.push(`  }`);
    }
    lines.push(`});`);
    lines.push("");
  }

  // 6. Stage 4b: registerFinalizer (in exact operator segment order, zero-closure LIFO dispose, O(1) skip when idle!)
  for (const seg of segments) {
    const t = tables[seg.tableIdx];
    if (seg.resources.length === 0) continue;
    const dName = `__dispose_finalizer_${seg.index}`;
    disposeNames.push(dName);

    const hasPendingResources = Boolean(segHasGuardedResources.get(seg.index));

    lines.push(`const ${dName} = registerFinalizer(() => {`);
    if (hasPendingResources) {
      const guardedInSeg = seg.resources.filter((r) => Boolean(r.guard));
      lines.push(`  if (${seg.name}_pendingResources.length > 0) {`);
      lines.push(`    for (let __i = 0; __i < ${seg.name}_pendingResources.length; __i += 3) {`);
      lines.push(`      const __resIdx = ${seg.name}_pendingResources[__i];`);
      lines.push(`      const __r = ${seg.name}_pendingResources[__i + 1];`);
      lines.push(`      const __resVal = ${seg.name}_pendingResources[__i + 2];`);
      for (let gi = 0; gi < guardedInSeg.length; gi++) {
        const r = guardedInSeg[gi];
        const kw = gi === 0 ? "if" : "} else if";
        lines.push(`      ${kw} (__resIdx === ${r.resIdx}) {`);
        if (r.disposeUsesId) {
          lines.push(`        const __id = ${t.archVar}.rowToId[__r];`);
        }
        if (r.disposeParam) {
          lines.push(`        const ${r.disposeParam} = __resVal;`);
        }
        lines.push(`        ${r.disposeCode}`);
      }
      lines.push(`      }`);
      lines.push(`    }`);
      lines.push(`    ${seg.name}_pendingResources.length = 0;`);
      lines.push(`  }`);
    }
    lines.push(`  if (!${t.name}_hasLifecycle) return;`);
    lines.push(`  const count = ${t.archVar}.count;`);
    lines.push(`  const cols = ${t.archVar}.cols;`);
    const anyDisposeUsesId = seg.resources.some((r) => r.disposeUsesId);
    lines.push(`  for (let __r = 0; __r < count; __r++) {`);
    lines.push(`    if (cols.__state[__r] !== 3) continue;`);
    if (anyDisposeUsesId) {
      lines.push(`    const __id = ${t.archVar}.rowToId[__r];`);
    }
    for (let ri = seg.resources.length - 1; ri >= 0; ri--) {
      const r = seg.resources[ri];
      const w = Math.floor(r.resIdx / 30);
      const bit = 1 << (r.resIdx % 30);
      lines.push(`    if (cols.__resAlive${w}[__r] & ${bit}) {`);
      lines.push(`      cols.__resAlive${w}[__r] &= ~${bit};`);
      lines.push(`      const __resVal = cols.${r.colName}[__r]; cols.${r.colName}[__r] = null;`);
      lines.push(`      {`);
      if (r.disposeParam) {
        lines.push(`        const ${r.disposeParam} = __resVal;`);
      }
      lines.push(`        ${r.disposeCode}`);
      lines.push(`      }`);
      lines.push(`    }`);
    }
    lines.push(`  }`);
    lines.push(`});`);
    lines.push("");
  }

  // 7. Stage 4c: registerCompact (Swap-Delete physical compaction, O(1) skip when no lifecycle!)
  for (const t of tables) {
    const dName = `__dispose_compact_${t.index}`;
    disposeNames.push(dName);
    lines.push(`const ${dName} = registerCompact(() => {`);
    lines.push(`  if (!${t.name}_hasLifecycle) return;`);
    lines.push(`  ${t.name}_hasLifecycle = false;`);
    lines.push(`  const cols = ${t.archVar}.cols;`);
    lines.push(`  let toFree = null;`);
    lines.push(`  const __stCol = cols.__state;`);
    lines.push(`  const __cnt = ${t.archVar}.count;`);
    lines.push(`  for (let __r = 0; __r < __cnt; __r++) {`);
    lines.push(`    if (__stCol[__r] === 3) {`);
    lines.push(`      if (toFree === null) toFree = [];`);
    lines.push(`      toFree.push(${t.archVar}.rowToId[__r]);`);
    lines.push(`    }`);
    lines.push(`  }`);
    lines.push(`  if (toFree !== null) {`);
    lines.push(`    if (toFree.length === __cnt) {`);
    lines.push(`      ${t.archVar}.reset();`);
    if (t.isLoop) {
      lines.push(`      ${t.name}_itemToEntity.clear();`);
    }
    lines.push(`    } else {`);
    lines.push(`      for (let i = 0; i < toFree.length; i++) {`);
    if (t.isLoop) {
      lines.push(`        const __fid = toFree[i];`);
      lines.push(`        const __fr = ${t.archVar}.idToRow[__fid];`);
      lines.push(`        const __itemId = cols.__listItemId[__fr];`);
      lines.push(`        if (${t.name}_itemToEntity.get(__itemId) === __fid) ${t.name}_itemToEntity.delete(__itemId);`);
      lines.push(`        ${t.archVar}.free(__fid);`);
    } else {
      lines.push(`        ${t.archVar}.free(toFree[i]);`);
    }
    lines.push(`      }`);
    lines.push(`    }`);
    if (tableHasRowSel(t)) {
      lines.push(`    ${t.name}_deltaSel.markAll();`);
    }
    lines.push(`  }`);
    if (t.branches.length > 0) {
      lines.push(`  const __postCnt = ${t.archVar}.count;`);
      for (const br of t.branches) {
        lines.push(`  for (let __r = 0; __r < __postCnt; __r++) cols.${br.id}__prev[__r] = cols.${br.id}[__r];`);
      }
    }
    lines.push(`});`);
    lines.push("");
  }
}
