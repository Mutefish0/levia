import {
  branchGenCol,
  coerceExpr,
  collectDepMasks,
  hoistLoopAccesses,
  isExactInequalitySafe,
  sameMaskMap,
  type ColumnRef,
  type DepMaskEntry,
  type FlattenedHookStep,
  type FlattenedResource,
  type SteadyGroup,
  type SteadyStep,
  type SystemSegment,
} from "../plan.js";
import {
  applyParentRowCSE,
  applySingletonRootFastPath,
  collectTransitiveBranchDepMasks,
  planSteadyGroups,
} from "../optimize.js";
import type { EmitContext } from "./types.js";
import {
  emitAncestorIdCopies,
  emitCommittedDiff,
  emitCommittedWrite,
  emitDepDiff,
  emitGuardCondition,
  emitHostCreate,
} from "./helpers.js";

const SPARSE_OP_GROUP_THRESHOLD = 12;

export function emitOperators(ctx: EmitContext): void {
  const {
    tables,
    segments,
    tableDirtyWords,
    tableDirtyWordPropCount,
    tableDirtyWordHostCount,
    segHasDynamicHostProps,
    tableHasGuardedHosts,
    segHasGuardedResources,
    tableColBits,
    tableMaskWordCounts,
  } = ctx.optimized;
  const { lines, useTemplateFeature, tableHasRowSel, segHasSinkSel, disposeNames } = ctx;
  const { hostHasTableCol, hostTemplateMemberToRootKey } = ctx.templatePlan;

  // 4. Stage 3: defineOperator (one per segment in fixed BFS order, with L1 O(1) skip guard!)
  for (const seg of segments) {
    const t = tables[seg.tableIdx];
    const isFirstSegOfTable = t.segmentIndices[0] === seg.index;
    const isLastSegOfTable =
      t.segmentIndices[t.segmentIndices.length - 1] === seg.index;
    const dName = `__dispose_op_${seg.index}`;
    disposeNames.push(dName);

    // Collect all reactive column dependencies of this operator for L1 skip guard
    const opAllDeps: ColumnRef[] = [];
    for (const step of seg.hookSteps) {
      for (const d of step.deps) opAllDeps.push(d);
    }
    for (const bid of seg.branchIds) {
      const br = t.branches.find((b) => b.id === bid)!;
      for (const d of br.deps) opAllDeps.push(d);
    }
    for (const h of seg.hosts) {
      for (const p of h.props) {
        if (!p.isEvent) {
          for (const d of p.deps) opAllDeps.push(d);
        }
      }
    }
    const opDepMasks = collectDepMasks(opAllDeps, tableColBits);

    // Collect inline staging mask words written in this segment & subscribed view mask words
    const inlineStagedWords = new Set<number>();
    for (const step of seg.hookSteps) {
      if (step.inlineStagedWords) {
        for (const w of step.inlineStagedWords) inlineStagedWords.add(w);
      }
    }
    const getMemoCols = (step: FlattenedHookStep): string[] =>
      step.recordFields
        ? step.recordFields.map((f) => f.colName)
        : step.colName
          ? [step.colName]
          : [];

    const viewMaskWords = new Set<number>();
    for (const step of seg.hookSteps) {
      if (step.kind === "memo") {
        for (const colName of getMemoCols(step)) {
          if (t.subscribed.has(colName)) {
            const bit = tableColBits.get(t.index)?.get(colName);
            if (bit) viewMaskWords.add(bit.wordIdx);
          }
        }
      }
    }
    // Ensure any self-table word updated by view memos is available in local __dm vars
    const localDeltaKeys = new Map<string, { tableIdx: number; wordIdx: number }>();
    for (const m of opDepMasks.values()) {
      localDeltaKeys.set(`${m.tableIdx}:${m.wordIdx}`, { tableIdx: m.tableIdx, wordIdx: m.wordIdx });
    }
    for (const w of viewMaskWords) {
      localDeltaKeys.set(`${t.index}:${w}`, { tableIdx: t.index, wordIdx: w });
    }

    lines.push(`const ${dName} = defineOperator(() => {`);
    // If this is the first segment of a <For> guarded by an <If> branch,
    // sync branch exit (cascade unmount) and branch re-enter (remount list items)
    if (t.isLoop && isFirstSegOfTable && t.loopGuard && t.listOwnerTableIdx !== undefined) {
      const ownerTable = tables[t.listOwnerTableIdx];
      const brId = t.loopGuard.branchId;
      const st = t.loopGuard.state;
      lines.push(`  for (let __pr = 0; __pr < ${ownerTable.archVar}.count; __pr++) {`);
      lines.push(`    const __pid = ${ownerTable.archVar}.rowToId[__pr];`);
      lines.push(`    const __prevBr = ${ownerTable.archVar}.cols.${brId}__prev[__pr];`);
      lines.push(`    const __curBr = ${ownerTable.archVar}.cols.${brId}[__pr];`);
      lines.push(`    if (__prevBr === ${st} && __curBr !== ${st}) {`);
      lines.push(`      for (let __cr = 0; __cr < ${t.archVar}.count; __cr++) {`);
      lines.push(`        if (${t.archVar}.cols.__parentId[__cr] === __pid) { ${t.archVar}.cols.__state[__cr] = 3; ${t.name}_hasLifecycle = true; }`);
      lines.push(`      }`);
      lines.push(`    } else if (__prevBr !== ${st} && __curBr === ${st}) {`);
      lines.push(`      const __lst = ${ownerTable.archVar}.cols.${t.listColName}[__pr];`);
      lines.push(`      if (__lst) {`);
      lines.push(`        for (const __item of __lst) {`);
      lines.push(`          const __existEid = ${t.name}_itemToEntity.get(__item.id);`);
      lines.push(`          if (__existEid !== undefined && ${t.archVar}.alive[__existEid] !== 0 && ${t.archVar}.cols.__state[${t.archVar}.idToRow[__existEid]] !== 3) continue;`);
      lines.push(`          const __eid = ${t.archVar}.alloc();`);
      lines.push(`          const __cr = ${t.archVar}.idToRow[__eid];`);
      lines.push(`          ${t.name}_itemToEntity.set(__item.id, __eid);`);
      lines.push(`          ${t.archVar}.cols.__parentId[__cr] = __pid;`);
      for (const copyLine of emitAncestorIdCopies(ctx, t, ownerTable, "__cr", "__pr", "          ")) {
        lines.push(copyLine);
      }
      lines.push(`          ${t.archVar}.cols.__listItemId[__cr] = __item.id;`);
      for (const f of t.itemFields ?? []) {
        const coerced = coerceExpr(f.type, `__item.${f.name}`);
        lines.push(`          ${t.archVar}.cols.__item_${f.name}[__cr] = ${coerced};`);
      }
      const tDirtyWords = tableDirtyWords.get(t.index) ?? 0;
      for (let w = 0; w < tDirtyWords; w++) {
        lines.push(`          ${t.archVar}.cols.__hostDirty${w}[__cr] = 0;`);
      }
      lines.push(`          ${t.archVar}.cols.__state[__cr] = 1;`);
      lines.push(`          ${t.name}_hasLifecycle = true;`);
      lines.push(`        }`);
      lines.push(`      }`);
      lines.push(`    }`);
      lines.push(`  }`);
    }
    lines.push(`  const count = ${t.archVar}.count;`);
    lines.push(`  if (count === 0) return;`);
    // L1 O(1) Operator Skip Guard: skip entire table scan when no lifecycle & no subscribed column changed!
    if (opDepMasks.size === 0) {
      lines.push(`  if (!${t.name}_hasLifecycle) return;`);
    } else {
      const skipChecks = [...opDepMasks.values()]
        .map((m) => `(${tables[m.tableIdx].name}_deltaColMask${m.wordIdx} & ${m.mask}) === 0`)
        .join(" && ");
      lines.push(`  if (!${t.name}_hasLifecycle && ${skipChecks}) return;`);
    }

    const segTracksHostDirty = Boolean(segHasDynamicHostProps.get(seg.index));

    const applyCSE = (bodyLines: string[], decls: string[], insertIndent: string): string[] =>
      applyParentRowCSE(tables, t, bodyLines, decls, insertIndent);

    // ========================================================================
    // M2: Steady-State Columnar Fast Path (Hook-Groups Outer, Row Loop Inner)
    //     + Same-Dep Fusion & Safe Read/Write Reordering
    // ========================================================================
    if (opDepMasks.size > 0) {
      const branchDepMasks = collectTransitiveBranchDepMasks(seg, t, segments, tableColBits);
      const steadyGroups = planSteadyGroups(seg, t, segTracksHostDirty, tableColBits);

      const steadyCondParts = [`!${t.name}_hasLifecycle`];
      for (const m of branchDepMasks.values()) {
        steadyCondParts.push(
          `(${tables[m.tableIdx].name}_deltaColMask${m.wordIdx} & ${m.mask}) === 0`,
        );
      }

      if (steadyGroups.length === 0) {
        lines.push(`  if (${steadyCondParts.join(" && ")}) return;`);
      } else {
        const useSparseGroupDispatch =
          steadyGroups.length >= SPARSE_OP_GROUP_THRESHOLD;
        const steadyInlineStagedWords = new Set<number>();
        const steadyViewMaskWords = new Set<number>();
        let steadyUsesDirty = false;
        let steadyTracksHostDirty = false;
        const steadyLocalDeltaKeys = new Map<string, { tableIdx: number; wordIdx: number }>();

        for (const g of steadyGroups) {
          if (!useSparseGroupDispatch && !sameMaskMap(g.depMasks, opDepMasks)) {
            for (const m of g.depMasks.values()) {
              steadyLocalDeltaKeys.set(`${m.tableIdx}:${m.wordIdx}`, {
                tableIdx: m.tableIdx,
                wordIdx: m.wordIdx,
              });
            }
          }
          for (const st of g.steps) {
            if (st.kind === "effect" && st.hookStep) {
              if (st.hookStep.usesDirty) steadyUsesDirty = true;
              if (st.hookStep.inlineStagedWords) {
                for (const w of st.hookStep.inlineStagedWords) {
                  steadyInlineStagedWords.add(w);
                }
              }
            } else if (st.kind === "memo" && st.hookStep) {
              for (const colName of getMemoCols(st.hookStep)) {
                if (!t.subscribed.has(colName)) continue;
                const bit = tableColBits.get(t.index)?.get(colName);
                if (bit) {
                  steadyViewMaskWords.add(bit.wordIdx);
                  if (!useSparseGroupDispatch) {
                    steadyLocalDeltaKeys.set(`${t.index}:${bit.wordIdx}`, {
                      tableIdx: t.index,
                      wordIdx: bit.wordIdx,
                    });
                  }
                }
              }
            } else if (st.kind === "sinkDirty") {
              steadyTracksHostDirty = true;
            }
          }
        }

        // Reusable emitter for a single steady group's inner row loop (M2 flat, M3 sparse bitset, M4 L2 Selection Vector)
        const opHasRowSel = tableHasRowSel(t);
        const opHasSinkSel = segHasSinkSel(seg);

        const emitSteadyGroupBody = (
          g: SteadyGroup,
          blockIndent: string,
          updateLocalDm: boolean,
        ): void => {
          const gUsesId = g.steps.some((s) => s.usesId);
          const sinkDirtyMerged = new Map<string, number>();
          const nonSinkSteps: SteadyStep[] = [];
          const gSubMemoBits: Array<{ wordIdx: number; bitMask: number }> = [];
          let gHasSelfInlineWrite = false;
          for (const st of g.steps) {
            if (st.kind === "sinkDirty") {
              sinkDirtyMerged.set(
                st.sinkDirtyCol!,
                (sinkDirtyMerged.get(st.sinkDirtyCol!) ?? 0) | st.sinkBitMask!,
              );
            } else {
              nonSinkSteps.push(st);
              if (
                st.kind === "effect" &&
                st.hookStep?.inlineStagedWords &&
                st.hookStep.inlineStagedWords.size > 0
              ) {
                gHasSelfInlineWrite = true;
              } else if (st.kind === "memo" && st.hookStep) {
                for (const colName of getMemoCols(st.hookStep)) {
                  if (!t.subscribed.has(colName)) continue;
                  const bit = tableColBits.get(t.index)!.get(colName)!;
                  gSubMemoBits.push({ wordIdx: bit.wordIdx, bitMask: bit.bitMask });
                }
              }
            }
          }
          const gHasSinkDirty = sinkDirtyMerged.size > 0;
          const wrapEffects = nonSinkSteps.length > 1 || gUsesId;
          const rowDiff = emitDepDiff(ctx, g.deps, t.index);

          const emitRowLoop = (loopMode: "full" | "sparse", indent: string): void => {
            if (gUsesId) {
              lines.push(`${indent}const __rowToId = ${t.archVar}.rowToId;`);
              lines.push(`${indent}const __gen = ${t.archVar}.gen;`);
            }
            const gLoopLines: string[] = [];
            if (loopMode === "sparse") {
              lines.push(`${indent}const __dRows = ${t.name}_deltaSel.rows;`);
              lines.push(`${indent}const __dCnt = ${t.name}_deltaSel.count;`);
              gLoopLines.push(`${indent}for (let __di = 0; __di < __dCnt; __di++) {`);
              gLoopLines.push(`${indent}  const __r = __dRows[__di];`);
            } else {
              gLoopLines.push(`${indent}for (let __r = 0; __r < count; __r++) {`);
            }
            if (g.guard) {
              gLoopLines.push(
                `${indent}  if (${t.archVar}.cols.${g.guard.branchId}[__r] !== ${g.guard.state}) continue;`,
              );
            }
            gLoopLines.push(`${indent}  if (${rowDiff}) {`);
            if (gUsesId) {
              gLoopLines.push(`${indent}    const __id = __rowToId[__r];`);
              gLoopLines.push(`${indent}    const __myGen = __gen[__id];`);
            }
            const trackSparseRowWrite = loopMode === "sparse" && opHasRowSel && gHasSelfInlineWrite;
            if (trackSparseRowWrite) {
              gLoopLines.push(`${indent}    const __hadDirty = __dirty; __dirty = false;`);
            }
            for (let sIdx = 0; sIdx < nonSinkSteps.length; sIdx++) {
              const st = nonSinkSteps[sIdx];
              const hs = st.hookStep!;
              if (st.kind === "memo") {
                if (hs.recordFields) {
                  const isLiteralFast = hs.recordFields.every(
                    (rf) => rf.sysFieldExpr !== undefined,
                  );
                  const recVar = `__recM${sIdx}`;
                  if (!isLiteralFast) {
                    gLoopLines.push(`${indent}    const ${recVar} = (${hs.sysCode});`);
                  }
                  for (let fIdx = 0; fIdx < hs.recordFields.length; fIdx++) {
                    const rf = hs.recordFields[fIdx];
                    const rawVal = isLiteralFast
                      ? rf.sysFieldExpr!
                      : `${recVar}.${rf.fieldName}`;
                    if (t.subscribed.has(rf.colName)) {
                      const bit = tableColBits.get(t.index)!.get(rf.colName)!;
                      const pVar = `__prevM${sIdx}_${fIdx}`;
                      const nVar = `__nextM${sIdx}_${fIdx}`;
                      const valDiff = isExactInequalitySafe(rf.type)
                        ? `${pVar} !== ${nVar}`
                        : `!Object.is(${pVar}, ${nVar})`;
                      const dmUpdate =
                        updateLocalDm &&
                        steadyLocalDeltaKeys.has(`${t.index}:${bit.wordIdx}`)
                          ? ` __dm_${t.index}_${bit.wordIdx} |= ${bit.bitMask};`
                          : "";
                      gLoopLines.push(
                        `${indent}    const ${pVar} = ${t.archVar}.cols.${rf.colName}[__r];`,
                      );
                      gLoopLines.push(
                        `${indent}    const ${nVar} = ${coerceExpr(rf.type, rawVal)};`,
                      );
                      gLoopLines.push(
                        `${indent}    if (${valDiff}) { ${t.archVar}.cols.${rf.colName}__prev[__r] = ${pVar}; ${t.archVar}.cols.${rf.colName}[__r] = ${nVar}; __vm${bit.wordIdx} |= ${bit.bitMask};${dmUpdate} }`,
                      );
                    } else {
                      gLoopLines.push(
                        `${indent}    ${t.archVar}.cols.${rf.colName}[__r] = ${coerceExpr(rf.type, rawVal)};`,
                      );
                    }
                  }
                } else {
                  const isSub = t.subscribed.has(hs.colName!);
                  if (isSub) {
                    const bit = tableColBits.get(t.index)!.get(hs.colName!)!;
                    const pVar = `__prevM${sIdx}`;
                    const nVar = `__nextM${sIdx}`;
                    const valDiff = isExactInequalitySafe(hs.type!)
                      ? `${pVar} !== ${nVar}`
                      : `!Object.is(${pVar}, ${nVar})`;
                    const dmUpdate =
                      updateLocalDm && steadyLocalDeltaKeys.has(`${t.index}:${bit.wordIdx}`)
                        ? ` __dm_${t.index}_${bit.wordIdx} |= ${bit.bitMask};`
                        : "";
                    gLoopLines.push(
                      `${indent}    const ${pVar} = ${t.archVar}.cols.${hs.colName}[__r];`,
                    );
                    gLoopLines.push(
                      `${indent}    const ${nVar} = ${coerceExpr(hs.type!, hs.sysCode)};`,
                    );
                    gLoopLines.push(
                      `${indent}    if (${valDiff}) { ${t.archVar}.cols.${hs.colName}__prev[__r] = ${pVar}; ${t.archVar}.cols.${hs.colName}[__r] = ${nVar}; __vm${bit.wordIdx} |= ${bit.bitMask};${dmUpdate} }`,
                    );
                  } else {
                    gLoopLines.push(
                      `${indent}    ${t.archVar}.cols.${hs.colName}[__r] = ${coerceExpr(hs.type!, hs.sysCode)};`,
                    );
                  }
                }
              } else {
                if (wrapEffects) {
                  gLoopLines.push(`${indent}    { ${hs.sysCode} }`);
                } else {
                  gLoopLines.push(`${indent}    ${hs.sysCode}`);
                }
              }
            }
            if (trackSparseRowWrite) {
              gLoopLines.push(
                `${indent}    if (__dirty) { ${t.name}_stagedSel.mark(__r, count); } else { __dirty = __hadDirty; }`,
              );
            }
            if (gHasSinkDirty) {
              for (const [dCol, mask] of sinkDirtyMerged) {
                const singleBitWord =
                  tableDirtyWordPropCount.get(`${t.index}:${dCol}`) === 1;
                const markStmt = singleBitWord
                  ? `${t.archVar}.cols.${dCol}[__r] = 1;`
                  : `${t.archVar}.cols.${dCol}[__r] |= ${mask};`;
                gLoopLines.push(`${indent}    ${markStmt}`);
              }
              gLoopLines.push(`${indent}    __segHostDirty = true;`);
              if (loopMode === "sparse" && opHasSinkSel) {
                gLoopLines.push(`${indent}    ${seg.name}_sinkSel.mark(__r, count);`);
              }
            }
            gLoopLines.push(`${indent}  }`);
            gLoopLines.push(`${indent}}`);

            const hoistedGroup = hoistLoopAccesses(gLoopLines, indent);
            const cseGroupBody = applyCSE(
              hoistedGroup.body,
              hoistedGroup.decls,
              `${indent}  `,
            );
            const finalGroupBody = applySingletonRootFastPath(
              tables,
              t,
              hoistedGroup.decls,
              cseGroupBody,
              indent,
            );
            lines.push(...hoistedGroup.decls);
            const groupLoc = nonSinkSteps.find((s) => s.hookStep?.loc)?.hookStep?.loc;
            if (groupLoc) {
              ctx.pushLines(finalGroupBody, groupLoc);
            } else {
              lines.push(...finalGroupBody);
            }

            if (loopMode === "full") {
              if (opHasRowSel && gSubMemoBits.length > 0) {
                const vmCheck = gSubMemoBits
                  .map((b) => `(__vm${b.wordIdx} & ${b.bitMask}) !== 0`)
                  .join(" || ");
                lines.push(`${indent}if (${vmCheck}) ${t.name}_deltaSel.markAll();`);
              }
              if (opHasSinkSel && gHasSinkDirty) {
                lines.push(`${indent}if (__segHostDirty) ${seg.name}_sinkSel.markAll();`);
              }
            }
          };

          // DBSP Join Differential Rule: Delta(P join C) = (Delta P join C) U (P join Delta C)
          // Only groups depending on self columns can take the O(|Delta C|) sparse row vector path.
          // Pure ancestor-dep groups (e.g. tick-driven particles) stay 100% branch-free dense loops!
          const ancestorDeps = g.deps.filter((d) => d.tableIdx !== t.index);
          const selfDeps = g.deps.filter((d) => d.tableIdx === t.index);
          if (opHasRowSel && selfDeps.length > 0) {
            const ancMasks = collectDepMasks(ancestorDeps, tableColBits);
            const sparseCondParts = [`!${t.name}_deltaSel.all`];
            for (const m of ancMasks.values()) {
              sparseCondParts.push(
                `(${tables[m.tableIdx].name}_deltaColMask${m.wordIdx} & ${m.mask}) === 0`,
              );
            }
            lines.push(`${blockIndent}if (${sparseCondParts.join(" && ")}) {`);
            emitRowLoop("sparse", `${blockIndent}  `);
            lines.push(`${blockIndent}} else {`);
            emitRowLoop("full", `${blockIndent}  `);
            lines.push(`${blockIndent}}`);
          } else {
            emitRowLoop("full", blockIndent);
          }
        };

        lines.push(`  if (${steadyCondParts.join(" && ")}) {`);
        if (steadyUsesDirty) {
          lines.push(`    let __dirty = false;`);
        }
        for (const w of [...steadyInlineStagedWords].sort((a, b) => a - b)) {
          lines.push(`    let __sm${w} = 0;`);
        }
        for (const w of [...steadyViewMaskWords].sort((a, b) => a - b)) {
          lines.push(`    let __vm${w} = 0;`);
        }
        for (const { tableIdx, wordIdx } of steadyLocalDeltaKeys.values()) {
          lines.push(
            `    let __dm_${tableIdx}_${wordIdx} = ${tables[tableIdx].name}_deltaColMask${wordIdx};`,
          );
        }
        if (steadyTracksHostDirty) {
          lines.push(`    let __segHostDirty = false;`);
        }

        if (useSparseGroupDispatch) {
          // ====================================================================
          // M3 Two-Stage Sparse Bitset Dispatch: Column Bitset -> Group Bitset
          //   Stage A: O(changedCols) via w & -w + Math.clz32
          //   Stage B: O(activeGroups) in strict topological order + same-pass memo cascade
          // ====================================================================
          const groupWords = Math.ceil(steadyGroups.length / 30);
          for (let hw = 0; hw < groupWords; hw++) {
            lines.push(`    let __hm${hw} = 0;`);
          }

          // Map each self-table memo produced in this segment to its producer group index
          const selfProducedMemoGroupIdx = new Map<string, number>();
          for (let gIdx = 0; gIdx < steadyGroups.length; gIdx++) {
            for (const st of steadyGroups[gIdx].steps) {
              if (st.writesSelfMemo !== null) {
                selfProducedMemoGroupIdx.set(st.writesSelfMemo, gIdx);
              }
            }
          }

          // Build static dispatch maps:
          //   1) External/base/prior-segment columns -> target group bitsets (Stage A)
          //   2) Self-produced subscribed memos -> downstream group bitsets (same-pass cascade in Stage B)
          const colToGroupMasks = new Map<
            string,
            {
              tableIdx: number;
              wordIdx: number;
              relevantMask: number;
              byBitPos: Map<number, Map<number, number>>;
            }
          >();
          const memoToGroupMasks = new Map<string, Map<number, number>>();

          for (let gIdx = 0; gIdx < steadyGroups.length; gIdx++) {
            const g = steadyGroups[gIdx];
            const hmWord = Math.floor(gIdx / 30);
            const hmBit = 1 << (gIdx % 30);
            for (const d of g.deps) {
              if (d.tableIdx === t.index && selfProducedMemoGroupIdx.has(d.colName)) {
                const producerIdx = selfProducedMemoGroupIdx.get(d.colName)!;
                if (gIdx <= producerIdx) {
                  throw new Error(
                    `[Levia] Internal topological order violation: group ${gIdx} depends on memo "${d.colName}" produced by group ${producerIdx}.`,
                  );
                }
                let mTargets = memoToGroupMasks.get(d.colName);
                if (!mTargets) {
                  mTargets = new Map<number, number>();
                  memoToGroupMasks.set(d.colName, mTargets);
                }
                mTargets.set(hmWord, (mTargets.get(hmWord) ?? 0) | hmBit);
                continue;
              }
              const bit = tableColBits.get(d.tableIdx)?.get(d.colName);
              if (!bit) continue;
              const key = `${d.tableIdx}:${bit.wordIdx}`;
              let entry = colToGroupMasks.get(key);
              if (!entry) {
                entry = {
                  tableIdx: d.tableIdx,
                  wordIdx: bit.wordIdx,
                  relevantMask: 0,
                  byBitPos: new Map(),
                };
                colToGroupMasks.set(key, entry);
              }
              entry.relevantMask |= bit.bitMask;
              const bitPos = 31 - Math.clz32(bit.bitMask);
              let targets = entry.byBitPos.get(bitPos);
              if (!targets) {
                targets = new Map<number, number>();
                entry.byBitPos.set(bitPos, targets);
              }
              targets.set(hmWord, (targets.get(hmWord) ?? 0) | hmBit);
            }
          }

          const formatHmOrs = (targets: Map<number, number>): string =>
            [...targets.entries()]
              .sort((a, b) => a[0] - b[0])
              .map(([hw, mask]) => `__hm${hw} |= ${mask};`)
              .join(" ");

          // Stage A: Activate affected group bits from non-zero source deltaColMasks
          for (const entry of colToGroupMasks.values()) {
            const srcMaskExpr = `${tables[entry.tableIdx].name}_deltaColMask${entry.wordIdx}`;
            if (entry.byBitPos.size < 4) {
              for (const [bitPos, targets] of [...entry.byBitPos.entries()].sort((a, b) => a[0] - b[0])) {
                lines.push(
                  `    if ((${srcMaskExpr} & ${1 << bitPos}) !== 0) { ${formatHmOrs(targets)} }`,
                );
              }
            } else {
              lines.push(`    {`);
              lines.push(`      let __cw = ${srcMaskExpr} & ${entry.relevantMask};`);
              lines.push(`      while (__cw !== 0) {`);
              lines.push(`        const __cb = __cw & -__cw;`);
              lines.push(`        __cw ^= __cb;`);
              lines.push(`        switch (31 - Math.clz32(__cb)) {`);
              for (const [bitPos, targets] of [...entry.byBitPos.entries()].sort((a, b) => a[0] - b[0])) {
                lines.push(`          case ${bitPos}: ${formatHmOrs(targets)} break;`);
              }
              lines.push(`        }`);
              lines.push(`      }`);
              lines.push(`    }`);
            }
          }

          // Stage B: Execute active groups in strict ascending topological order (low-bit -> high-bit)
          for (let hw = 0; hw < groupWords; hw++) {
            const startIdx = hw * 30;
            const endIdx = Math.min(steadyGroups.length, startIdx + 30);
            lines.push(`    while (__hm${hw} !== 0) {`);
            lines.push(`      const __hb = __hm${hw} & -__hm${hw};`);
            lines.push(`      __hm${hw} ^= __hb;`);
            lines.push(`      switch (31 - Math.clz32(__hb)) {`);
            for (let gIdx = startIdx; gIdx < endIdx; gIdx++) {
              const localIdx = gIdx - startIdx;
              const g = steadyGroups[gIdx];
              lines.push(`        case ${localIdx}: {`);
              emitSteadyGroupBody(g, "          ", false);
              // Propagate any changed self-produced memos to downstream groups in higher bit/word positions
              for (const st of g.steps) {
                if (st.writesSelfMemo === null) continue;
                const targets = memoToGroupMasks.get(st.writesSelfMemo);
                if (!targets || targets.size === 0) continue;
                const bit = tableColBits.get(t.index)!.get(st.writesSelfMemo)!;
                lines.push(
                  `          if ((__vm${bit.wordIdx} & ${bit.bitMask}) !== 0) { ${formatHmOrs(targets)} }`,
                );
              }
              lines.push(`          break;`);
              lines.push(`        }`);
            }
            lines.push(`      }`);
            lines.push(`    }`);
          }
        } else {
          // Narrow operator (< 12 groups): zero-overhead flat columnar dispatch (M2)
          for (const g of steadyGroups) {
            const needOuterMaskCheck = !sameMaskMap(g.depMasks, opDepMasks);
            if (needOuterMaskCheck) {
              const maskCond = [...g.depMasks.values()]
                .map((m) => `(__dm_${m.tableIdx}_${m.wordIdx} & ${m.mask}) !== 0`)
                .join(" || ");
              lines.push(`    if (${maskCond}) {`);
            } else if (steadyGroups.length > 1) {
              lines.push(`    {`);
            }
            const blockIndent =
              needOuterMaskCheck || steadyGroups.length > 1 ? "      " : "    ";
            emitSteadyGroupBody(g, blockIndent, true);
            if (needOuterMaskCheck || steadyGroups.length > 1) {
              lines.push(`    }`);
            }
          }
        }

        for (const w of [...steadyInlineStagedWords].sort((a, b) => a - b)) {
          lines.push(`    if (__sm${w} !== 0) ${t.name}_stagedColMask${w} |= __sm${w};`);
        }
        for (const w of [...steadyViewMaskWords].sort((a, b) => a - b)) {
          lines.push(
            `    if (__vm${w} !== 0) { ${t.name}_deltaColMask${w} |= __vm${w}; ${t.name}_prevDeltaColMask${w} |= __vm${w}; }`,
          );
        }
        if (steadyTracksHostDirty) {
          lines.push(`    if (__segHostDirty) ${seg.name}_hasHostDirty = true;`);
        }
        if (steadyUsesDirty) {
          lines.push(`    if (__dirty) scheduleFlush();`);
        }
        lines.push(`    return;`);
        lines.push(`  }`);
      }
    }

    // Lifecycle Slow Path (newly inserted rows, deleting rows, or <If> branch transitions)
    lines.push(`  const cols = ${t.archVar}.cols;`);
    lines.push(`  const col___state = cols.__state;`);
    lines.push(`  let __dirty = false;`);
    for (const w of [...inlineStagedWords].sort((a, b) => a - b)) {
      lines.push(`  let __sm${w} = 0;`);
    }
    for (const w of [...viewMaskWords].sort((a, b) => a - b)) {
      lines.push(`  let __vm${w} = 0;`);
    }
    for (const { tableIdx, wordIdx } of localDeltaKeys.values()) {
      lines.push(
        `  let __dm_${tableIdx}_${wordIdx} = ${tables[tableIdx].name}_deltaColMask${wordIdx};`,
      );
    }
    if (segTracksHostDirty) {
      lines.push(`  let __segHostDirty = false;`);
    }
    // Hoist hot-loop column arrays & parent idToRow outside the loop
    const segBodyLines: string[] = [];
    const loopUsesId =
      seg.hookSteps.some((s) => s.usesId) ||
      seg.initLines.some((l) => l.includes("__id") || l.includes("__myGen")) ||
      [...seg.branchInitLines.values()].some(
        (b) =>
          b.then.some((l) => l.includes("__id") || l.includes("__myGen")) ||
          b.else.some((l) => l.includes("__id") || l.includes("__myGen")),
      );
    if (loopUsesId) {
      lines.push(`  const __rowToId = ${t.archVar}.rowToId;`);
      lines.push(`  const __gen = ${t.archVar}.gen;`);
    }

    const sysLoopLines: string[] = [];
    sysLoopLines.push(`  for (let __r = 0; __r < count; __r++) {`);
    sysLoopLines.push(`    const __st = col___state[__r];`);
    sysLoopLines.push(`    if (__st === 3) continue;`);
    if (loopUsesId) {
      sysLoopLines.push(`    const __id = __rowToId[__r];`);
      sysLoopLines.push(`    const __myGen = __gen[__id];`);
    }
    void segBodyLines;

    // Case A: Newly inserted row (__st === 1) -> run init lines ONLY (no update!)
    sysLoopLines.push(`    if (__st === 1) {`);
    for (const line of seg.initLines) {
      sysLoopLines.push(`      ${line}`);
    }
    // Evaluate branches owned by this segment on init
    for (const bid of seg.branchIds) {
      const br = t.branches.find((b) => b.id === bid)!;
      const pCond = emitGuardCondition(t, br.parentGuard);
      sysLoopLines.push(
        `      cols.${br.id}[__r] = (${pCond}) ? ((${br.testSysExpr}) ? 1 : ${br.hasAlternate ? 2 : 0}) : 0;`,
      );
      sysLoopLines.push(`      cols.${br.id}__prev[__r] = 0;`);
      const bInit = seg.branchInitLines.get(bid);
      if (bInit && bInit.then.length > 0) {
        sysLoopLines.push(`      if (cols.${br.id}[__r] === 1) {`);
        for (const l of bInit.then) sysLoopLines.push(`        ${l}`);
        sysLoopLines.push(`      }`);
      }
      if (bInit && bInit.else.length > 0) {
        sysLoopLines.push(`      if (cols.${br.id}[__r] === 2) {`);
        for (const l of bInit.else) sysLoopLines.push(`        ${l}`);
        sysLoopLines.push(`      }`);
      }
    }
    // Hydrate initial items of any nested <List> owned by a dynamically mounted loop row
    if (t.isLoop) for (const childT of tables) {
      if (
        !childT.isLoop ||
        childT.loopGuard ||
        childT.listOwnerTableIdx !== t.index ||
        !childT.listColName
      ) {
        continue;
      }
      const listInitMarker = `.cols.${childT.listColName}[__r] =`;
      if (!seg.initLines.some((l) => l.includes(listInitMarker))) continue;
      sysLoopLines.push(`      {`);
      sysLoopLines.push(`        const __pid = ${t.archVar}.rowToId[__r];`);
      sysLoopLines.push(`        const __lst = ${t.archVar}.cols.${childT.listColName}[__r];`);
      sysLoopLines.push(`        if (__lst) {`);
      sysLoopLines.push(`          for (const __item of __lst) {`);
      sysLoopLines.push(
        `            const __existEid = ${childT.name}_itemToEntity.get(__item.id);`,
      );
      sysLoopLines.push(
        `            if (__existEid !== undefined && ${childT.archVar}.alive[__existEid] !== 0 && ${childT.archVar}.cols.__state[${childT.archVar}.idToRow[__existEid]] !== 3) continue;`,
      );
      sysLoopLines.push(`            const __eid = ${childT.archVar}.alloc();`);
      sysLoopLines.push(`            const __cr = ${childT.archVar}.idToRow[__eid];`);
      sysLoopLines.push(`            ${childT.name}_itemToEntity.set(__item.id, __eid);`);
      sysLoopLines.push(`            ${childT.archVar}.cols.__parentId[__cr] = __pid;`);
      for (const copyLine of emitAncestorIdCopies(ctx, childT, t, "__cr", "__r", "            ")) {
        sysLoopLines.push(copyLine);
      }
      sysLoopLines.push(`            ${childT.archVar}.cols.__listItemId[__cr] = __item.id;`);
      for (const f of childT.itemFields ?? []) {
        const coerced = coerceExpr(f.type, `__item.${f.name}`);
        sysLoopLines.push(`            ${childT.archVar}.cols.__item_${f.name}[__cr] = ${coerced};`);
      }
      const cDirtyWords = tableDirtyWords.get(childT.index) ?? 0;
      for (let w = 0; w < cDirtyWords; w++) {
        sysLoopLines.push(`            ${childT.archVar}.cols.__hostDirty${w}[__cr] = 0;`);
      }
      sysLoopLines.push(`            ${childT.archVar}.cols.__state[__cr] = 1;`);
      sysLoopLines.push(`            ${childT.name}_hasLifecycle = true;`);
      sysLoopLines.push(`          }`);
      sysLoopLines.push(`        }`);
      sysLoopLines.push(`      }`);
    }
    if (isLastSegOfTable) {
      sysLoopLines.push(`      cols.__state[__r] = 2;`);
    }
    sysLoopLines.push(`      continue;`);
    sysLoopLines.push(`    }`);

    const emitMemoUpdate = (step: FlattenedHookStep, indent: string) => {
      if (step.deps.length === 0) return;
      const cond = emitDepDiff(ctx, step.deps, t.index, opDepMasks);
      sysLoopLines.push(`${indent}if (${cond}) {`);
      if (step.recordFields) {
        const isLiteralFast = step.recordFields.every(
          (rf) => rf.sysFieldExpr !== undefined,
        );
        if (!isLiteralFast) {
          sysLoopLines.push(`${indent}  const __recM = (${step.sysCode});`);
        }
        for (let fIdx = 0; fIdx < step.recordFields.length; fIdx++) {
          const rf = step.recordFields[fIdx];
          const rawVal = isLiteralFast
            ? rf.sysFieldExpr!
            : `__recM.${rf.fieldName}`;
          if (t.subscribed.has(rf.colName)) {
            const bit = tableColBits.get(t.index)!.get(rf.colName)!;
            const pVar = `__prevM_${fIdx}`;
            const nVar = `__nextM_${fIdx}`;
            const valDiff = isExactInequalitySafe(rf.type)
              ? `${pVar} !== ${nVar}`
              : `!Object.is(${pVar}, ${nVar})`;
            sysLoopLines.push(
              `${indent}  const ${pVar} = ${t.archVar}.cols.${rf.colName}[__r];`,
            );
            sysLoopLines.push(
              `${indent}  const ${nVar} = ${coerceExpr(rf.type, rawVal)};`,
            );
            sysLoopLines.push(
              `${indent}  if (${valDiff}) { ${t.archVar}.cols.${rf.colName}__prev[__r] = ${pVar}; ${t.archVar}.cols.${rf.colName}[__r] = ${nVar}; __vm${bit.wordIdx} |= ${bit.bitMask}; __dm_${t.index}_${bit.wordIdx} |= ${bit.bitMask}; }`,
            );
          } else {
            sysLoopLines.push(
              `${indent}  ${t.archVar}.cols.${rf.colName}[__r] = ${coerceExpr(rf.type, rawVal)};`,
            );
          }
        }
      } else {
        const isSub = t.subscribed.has(step.colName!);
        if (isSub) {
          const bit = tableColBits.get(t.index)!.get(step.colName!)!;
          const valDiff = isExactInequalitySafe(step.type!)
            ? `__prevM !== __nextM`
            : `!Object.is(__prevM, __nextM)`;
          sysLoopLines.push(`${indent}  const __prevM = ${t.archVar}.cols.${step.colName}[__r];`);
          sysLoopLines.push(`${indent}  const __nextM = ${coerceExpr(step.type!, step.sysCode)};`);
          sysLoopLines.push(
            `${indent}  if (${valDiff}) { ${t.archVar}.cols.${step.colName}__prev[__r] = __prevM; ${t.archVar}.cols.${step.colName}[__r] = __nextM; __vm${bit.wordIdx} |= ${bit.bitMask}; __dm_${t.index}_${bit.wordIdx} |= ${bit.bitMask}; }`,
          );
        } else {
          sysLoopLines.push(
            `${indent}  ${t.archVar}.cols.${step.colName}[__r] = ${coerceExpr(step.type!, step.sysCode)};`,
          );
        }
      }
      sysLoopLines.push(`${indent}}`);
    };

    // Case B: Surviving row (__st === 2)
    // 1. Run unguarded views & triggers first (parent runs before evaluating child branches)
    for (const step of seg.hookSteps) {
      if (step.guard) continue;
      if (step.kind === "memo") {
        emitMemoUpdate(step, "    ");
      } else {
        const cond = emitDepDiff(ctx, step.deps, t.index, opDepMasks);
        sysLoopLines.push(`    if (${cond}) {`);
        sysLoopLines.push(`      ${step.sysCode}`);
        sysLoopLines.push(`    }`);
      }
    }

    // 2. Evaluate <If> branches owned by this segment BEFORE running guarded child hooks!
    //    If a branch exits, immediately bump its generation and enqueue its hosts/cleanups
    //    so multi-pass convergence (including true -> false -> true flips) never loses exits!
    for (const bid of seg.branchIds) {
      const br = t.branches.find((b) => b.id === bid)!;
      const pCond = emitGuardCondition(t, br.parentGuard);
      sysLoopLines.push(`    {`);
      sysLoopLines.push(`      const __prevBr = cols.${br.id}[__r];`);
      sysLoopLines.push(`      cols.${br.id}__prev[__r] = __prevBr;`);
      sysLoopLines.push(
        `      const __nextBr = (${pCond}) ? ((${br.testSysExpr}) ? 1 : ${br.hasAlternate ? 2 : 0}) : 0;`,
      );
      sysLoopLines.push(`      cols.${br.id}[__r] = __nextBr;`);

      const emitBranchExit = (st: 1 | 2) => {
        const exitHosts = t.hosts.filter(
          (h) => h.guard?.branchId === br.id && h.guard.state === st,
        );
        const exitResources: Array<{ ownerSeg: SystemSegment; resource: FlattenedResource }> = [];
        for (const sIdx of t.segmentIndices) {
          const s = segments[sIdx];
          for (const r of s.resources) {
            if (r.guard?.branchId === br.id && r.guard.state === st) {
              exitResources.push({ ownerSeg: s, resource: r });
            }
          }
        }
        sysLoopLines.push(`      if (__prevBr === ${st} && __nextBr !== ${st}) {`);
        sysLoopLines.push(`        cols.${branchGenCol(br.id, st)}[__r]++;`);
        for (const h of exitHosts) {
          if (!hostHasTableCol(t.index, h.colName)) continue;
          if (useTemplateFeature && hostTemplateMemberToRootKey.has(`${t.index}:${h.colName}`)) {
            sysLoopLines.push(`        cols.${h.colName}[__r] = null;`);
          } else {
            sysLoopLines.push(
              `        if (cols.${h.colName}[__r] !== null) { ${t.name}_pendingRemoveHosts.push(cols.${h.colName}[__r]); cols.${h.colName}[__r] = null; }`,
            );
          }
        }
        for (let idx = exitResources.length - 1; idx >= 0; idx--) {
          const { ownerSeg, resource: r } = exitResources[idx];
          const w = Math.floor(r.resIdx / 30);
          const bit = 1 << (r.resIdx % 30);
          sysLoopLines.push(
            `        if (cols.__resAlive${w}[__r] & ${bit}) { cols.__resAlive${w}[__r] &= ~${bit}; ${ownerSeg.name}_pendingResources.push(${r.resIdx}, __r, cols.${r.colName}[__r]); cols.${r.colName}[__r] = null; }`,
          );
        }
        sysLoopLines.push(`        ${t.name}_hasLifecycle = true;`);
        sysLoopLines.push(`      }`);
      };

      emitBranchExit(1);
      if (br.hasAlternate) emitBranchExit(2);

      // If entering a branch on this round, run branch init lines (and mark lifecycle for Sink)
      const bInit = seg.branchInitLines.get(bid);
      sysLoopLines.push(`      if (__prevBr !== 1 && __nextBr === 1) {`);
      sysLoopLines.push(`        ${t.name}_hasLifecycle = true;`);
      if (bInit && bInit.then.length > 0) {
        for (const l of bInit.then) sysLoopLines.push(`        ${l}`);
      }
      sysLoopLines.push(`      }`);
      if (br.hasAlternate) {
        sysLoopLines.push(`      if (__prevBr !== 2 && __nextBr === 2) {`);
        sysLoopLines.push(`        ${t.name}_hasLifecycle = true;`);
        if (bInit && bInit.else.length > 0) {
          for (const l of bInit.else) sysLoopLines.push(`        ${l}`);
        }
        sysLoopLines.push(`      }`);
      }
      sysLoopLines.push(`    }`);
    }

    // 3. Run guarded views & triggers ONLY when the branch was already mounted before this round AND stays mounted
    for (const step of seg.hookSteps) {
      if (!step.guard) continue;
      const brId = step.guard.branchId;
      const st = step.guard.state;
      sysLoopLines.push(
        `    if (cols.${brId}__prev[__r] === ${st} && cols.${brId}[__r] === ${st}) {`,
      );
      if (step.kind === "memo") {
        emitMemoUpdate(step, "      ");
      } else {
        const cond = emitDepDiff(ctx, step.deps, t.index, opDepMasks);
        sysLoopLines.push(`      if (${cond}) {`);
        sysLoopLines.push(`        ${step.sysCode}`);
        sysLoopLines.push(`      }`);
      }
      sysLoopLines.push(`    }`);
    }

    // 4. Accumulate __hostDirty bits for dynamic sink props in this segment
    //    (0 code emitted for tables without dynamic sink props!)
    if (segTracksHostDirty) {
      for (const h of seg.hosts) {
        const dynProps = h.props.filter((p) => Boolean(p.dynamicMeta));
        if (dynProps.length === 0) continue;
        // Group props sharing identical diff condition + dirty word to avoid redundant diff checks
        const groups = new Map<string, { cond: string; dirtyCol: string; mask: number }>();
        for (const p of dynProps) {
          const m = p.dynamicMeta!;
          const cond = emitDepDiff(ctx, p.deps, t.index, opDepMasks);
          const key = `${m.dirtyColName}::${cond}`;
          const existing = groups.get(key);
          if (existing) {
            existing.mask |= m.bitMask;
          } else {
            groups.set(key, { cond, dirtyCol: m.dirtyColName, mask: m.bitMask });
          }
        }
        if (!h.guard) {
          for (const g of groups.values()) {
            const singleBitWord =
              tableDirtyWordPropCount.get(`${t.index}:${g.dirtyCol}`) === 1;
            const markStmt = singleBitWord
              ? `${t.archVar}.cols.${g.dirtyCol}[__r] = 1;`
              : `${t.archVar}.cols.${g.dirtyCol}[__r] |= ${g.mask};`;
            sysLoopLines.push(
              `    if (${g.cond}) { ${markStmt} __segHostDirty = true; }`,
            );
          }
        } else {
          const brId = h.guard.branchId;
          const st = h.guard.state;
          sysLoopLines.push(
            `    if (cols.${brId}__prev[__r] === ${st} && cols.${brId}[__r] === ${st}) {`,
          );
          for (const g of groups.values()) {
            const singleBitWord =
              tableDirtyWordPropCount.get(`${t.index}:${g.dirtyCol}`) === 1;
            const markStmt = singleBitWord
              ? `${t.archVar}.cols.${g.dirtyCol}[__r] = 1;`
              : `${t.archVar}.cols.${g.dirtyCol}[__r] |= ${g.mask};`;
            sysLoopLines.push(
              `      if (${g.cond}) { ${markStmt} __segHostDirty = true; }`,
            );
          }
          sysLoopLines.push(`    }`);
        }
      }
    }

    sysLoopLines.push(`  }`);
    const hoistedSys = hoistLoopAccesses(sysLoopLines);
    const finalSysBody = applyCSE(hoistedSys.body, hoistedSys.decls, "    ");
    // A static component tree can exceed the engine's argument limit for push(...lines).
    for (const line of hoistedSys.decls) lines.push(line);
    for (const line of finalSysBody) lines.push(line);
    for (const w of [...inlineStagedWords].sort((a, b) => a - b)) {
      lines.push(`  if (__sm${w} !== 0) ${t.name}_stagedColMask${w} |= __sm${w};`);
    }
    for (const w of [...viewMaskWords].sort((a, b) => a - b)) {
      lines.push(
        `  if (__vm${w} !== 0) { ${t.name}_deltaColMask${w} |= __vm${w}; ${t.name}_prevDeltaColMask${w} |= __vm${w}; }`,
      );
    }
    if (tableHasRowSel(t) && viewMaskWords.size > 0) {
      const anyVm = [...viewMaskWords].map((w) => `__vm${w}`).join(" | ");
      lines.push(`  if ((${anyVm}) !== 0) ${t.name}_deltaSel.markAll();`);
    }
    if (segTracksHostDirty) {
      if (segHasSinkSel(seg)) {
        lines.push(`  if (__segHostDirty) { ${seg.name}_hasHostDirty = true; ${seg.name}_sinkSel.markAll(); }`);
      } else {
        lines.push(`  if (__segHostDirty) ${seg.name}_hasHostDirty = true;`);
      }
    }
    lines.push(`  if (__dirty) scheduleFlush();`);
    lines.push(`});`);
    lines.push("");
  }
}
