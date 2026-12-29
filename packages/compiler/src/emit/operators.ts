import { walk } from "estree-walker";
import {
  b,
  cloneAst,
  parseJsExpr,
  parseJsStmts,
  type AstNode,
} from "../ast-builder.js";
import {
  branchGenCol,
  coerceExpr,
  coerceExprAst,
  collectDepMasks,
  hoistLoopAccessesAst,
  isExactInequalitySafe,
  sameMaskMap,
  type ColumnRef,
  type FlattenedHookStep,
  type FlattenedResource,
  type SteadyGroup,
  type SteadyStep,
  type SystemSegment,
} from "../plan.js";
import {
  applyParentRowCSEAst,
  applySingletonRootFastPathAst,
  collectTransitiveBranchDepMasks,
  planSteadyGroups,
} from "../optimize.js";
import type { EmitContext } from "./types.js";
import {
  emitAncestorIdCopiesAst,
  emitDepDiffAst,
  emitGuardConditionAst,
  stampLocTree,
} from "./helpers.js";

const SPARSE_OP_GROUP_THRESHOLD = 12;

function stmtsUseId(stmts: readonly AstNode[]): boolean {
  let found = false;
  for (const st of stmts) {
    if (found) break;
    walk(st as any, {
      enter(node: any) {
        if (found) {
          this.skip();
          return;
        }
        if (
          node.type === "Identifier" &&
          (node.name === "__id" || node.name === "__myGen")
        ) {
          found = true;
          this.skip();
        }
      },
    });
  }
  return found;
}

export function emitOperators(ctx: EmitContext): void {
  const {
    tables,
    segments,
    tableDirtyWords,
    tableDirtyWordPropCount,
    segHasDynamicHostProps,
    tableColBits,
  } = ctx.optimized;
  const { emitter, useTemplateFeature, tableHasRowSel, segHasSinkSel, disposeNames } = ctx;
  const { hostHasTableCol, hostTemplateMemberToRootKey } = ctx.templatePlan;

  // 4. Stage 3: defineOperator (one per segment in fixed BFS order) via ESTree AST
  for (const seg of segments) {
    const t = tables[seg.tableIdx];
    const isFirstSegOfTable = t.segmentIndices[0] === seg.index;
    const isLastSegOfTable =
      t.segmentIndices[t.segmentIndices.length - 1] === seg.index;
    const dName = `__dispose_op_${seg.index}`;
    disposeNames.push(dName);

    const opAllDeps: ColumnRef[] = [];
    for (const step of seg.hookSteps) {
      for (const d of step.deps) opAllDeps.push(d);
    }
    for (const bid of seg.branchIds) {
      const br = t.branches.find((x) => x.id === bid)!;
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
    const localDeltaKeys = new Map<string, { tableIdx: number; wordIdx: number }>();
    for (const m of opDepMasks.values()) {
      localDeltaKeys.set(`${m.tableIdx}:${m.wordIdx}`, {
        tableIdx: m.tableIdx,
        wordIdx: m.wordIdx,
      });
    }
    for (const w of viewMaskWords) {
      localDeltaKeys.set(`${t.index}:${w}`, { tableIdx: t.index, wordIdx: w });
    }

    const opBody: AstNode[] = [];

    // Sync branch exit (cascade unmount) and branch re-enter (remount list items)
    if (t.isLoop && isFirstSegOfTable && t.loopGuard && t.listOwnerTableIdx !== undefined) {
      const ownerTable = tables[t.listOwnerTableIdx];
      const brId = t.loopGuard.branchId;
      const st = t.loopGuard.state;
      const itemBody: AstNode[] = [
        b.varDecl(
          "const",
          "__existEid",
          b.call(b.memberChain(`${t.name}_itemToEntity`, "get"), [
            b.memberChain("__item", "id"),
          ]),
        ),
        b.ifStmt(
          b.foldLogical("&&", [
            b.binary("!==", b.id("__existEid"), b.id("undefined")),
            b.binary("!==", b.idx(b.memberChain(t.archVar, "alive"), "__existEid"), b.lit(0)),
            b.binary(
              "!==",
              b.idx(
                b.memberChain(t.archVar, "cols", "__state"),
                b.idx(b.memberChain(t.archVar, "idToRow"), "__existEid"),
              ),
              b.lit(3),
            ),
          ]),
          b.cont(),
        ),
        b.varDecl("const", "__eid", b.call(b.memberChain(t.archVar, "alloc"))),
        b.varDecl("const", "__cr", b.idx(b.memberChain(t.archVar, "idToRow"), "__eid")),
        b.exprStmt(
          b.call(b.memberChain(`${t.name}_itemToEntity`, "set"), [
            b.memberChain("__item", "id"),
            b.id("__eid"),
          ]),
        ),
        b.exprStmt(
          b.assign(b.idx(b.memberChain(t.archVar, "cols", "__parentId"), "__cr"), b.id("__pid")),
        ),
        ...emitAncestorIdCopiesAst(t, ownerTable, "__cr", "__pr"),
        b.exprStmt(
          b.assign(
            b.idx(b.memberChain(t.archVar, "cols", "__listItemId"), "__cr"),
            b.memberChain("__item", "id"),
          ),
        ),
      ];
      for (const f of t.itemFields ?? []) {
        itemBody.push(
          b.exprStmt(
            b.assign(
              b.idx(b.memberChain(t.archVar, "cols", `__item_${f.name}`), "__cr"),
              parseJsExpr(coerceExpr(f.type, `__item.${f.name}`)),
            ),
          ),
        );
      }
      for (let w = 0; w < (tableDirtyWords.get(t.index) ?? 0); w++) {
        itemBody.push(
          b.exprStmt(
            b.assign(b.idx(b.memberChain(t.archVar, "cols", `__hostDirty${w}`), "__cr"), b.lit(0)),
          ),
        );
      }
      itemBody.push(
        b.exprStmt(b.assign(b.idx(b.memberChain(t.archVar, "cols", "__state"), "__cr"), b.lit(1))),
        b.exprStmt(b.assign(b.id(`${t.name}_hasLifecycle`), b.lit(true))),
      );

      opBody.push(
        b.forRange("__pr", b.memberChain(ownerTable.archVar, "count"), [
          b.varDecl("const", "__pid", b.idx(b.memberChain(ownerTable.archVar, "rowToId"), "__pr")),
          b.varDecl(
            "const",
            "__prevBr",
            b.idx(b.memberChain(ownerTable.archVar, "cols", `${brId}__prev`), "__pr"),
          ),
          b.varDecl(
            "const",
            "__curBr",
            b.idx(b.memberChain(ownerTable.archVar, "cols", brId), "__pr"),
          ),
          b.ifStmt(
            b.logical(
              "&&",
              b.binary("===", b.id("__prevBr"), b.lit(st)),
              b.binary("!==", b.id("__curBr"), b.lit(st)),
            ),
            [
              b.forRange("__cr", b.memberChain(t.archVar, "count"), [
                b.ifStmt(
                  b.binary(
                    "===",
                    b.idx(b.memberChain(t.archVar, "cols", "__parentId"), "__cr"),
                    b.id("__pid"),
                  ),
                  [
                    b.exprStmt(
                      b.assign(
                        b.idx(b.memberChain(t.archVar, "cols", "__state"), "__cr"),
                        b.lit(3),
                      ),
                    ),
                    b.exprStmt(b.assign(b.id(`${t.name}_hasLifecycle`), b.lit(true))),
                  ],
                ),
              ]),
            ],
            b.ifStmt(
              b.logical(
                "&&",
                b.binary("!==", b.id("__prevBr"), b.lit(st)),
                b.binary("===", b.id("__curBr"), b.lit(st)),
              ),
              [
                b.varDecl(
                  "const",
                  "__lst",
                  b.idx(b.memberChain(ownerTable.archVar, "cols", t.listColName!), "__pr"),
                ),
                b.ifStmt(b.id("__lst"), [b.forOf("__item", b.id("__lst"), itemBody)]),
              ],
            ),
          ),
        ]),
      );
    }

    opBody.push(
      b.varDecl("const", "__count", b.memberChain(t.archVar, "count")),
      b.ifStmt(b.binary("===", b.id("__count"), b.lit(0)), b.ret()),
    );

    if (opDepMasks.size === 0) {
      opBody.push(b.ifStmt(b.unary("!", b.id(`${t.name}_hasLifecycle`)), b.ret()));
    } else {
      const skipNodes: AstNode[] = [
        b.unary("!", b.id(`${t.name}_hasLifecycle`)),
        ...[...opDepMasks.values()].map((m) =>
          b.binary(
            "===",
            b.binary("&", b.id(`${tables[m.tableIdx].name}_deltaColMask${m.wordIdx}`), b.lit(m.mask)),
            b.lit(0),
          ),
        ),
      ];
      opBody.push(b.ifStmt(b.foldLogical("&&", skipNodes), b.ret()));
    }

    const segTracksHostDirty = Boolean(segHasDynamicHostProps.get(seg.index));

    // Helper: emit memo column evaluation statements (both scalar and 1-level record)
    const emitMemoStepAst = (
      hs: FlattenedHookStep,
      sIdx: number | null,
      shouldUpdateDm: (wordIdx: number) => boolean,
    ): AstNode[] => {
      const out: AstNode[] = [];
      const suffix = sIdx !== null ? String(sIdx) : "";
      if (hs.recordFields) {
        const isLiteralFast = hs.recordFields.every((rf) => rf.sysFieldExpr !== undefined);
        const recVar = `__recM${suffix}`;
        if (!isLiteralFast) {
          const exprNode = hs.sysAst
            ? cloneAst(hs.sysAst)
            : stampLocTree(parseJsExpr(hs.sysCode), hs.loc);
          out.push(b.varDecl("const", recVar, exprNode, exprNode.loc ?? hs.loc));
        }
        for (let fIdx = 0; fIdx < hs.recordFields.length; fIdx++) {
          const rf = hs.recordFields[fIdx];
          const coercedNode = isLiteralFast
            ? rf.sysFieldAst
              ? coerceExprAst(rf.type, cloneAst(rf.sysFieldAst))
              : stampLocTree(parseJsExpr(coerceExpr(rf.type, rf.sysFieldExpr!)), hs.loc)
            : coerceExprAst(rf.type, b.member(b.id(recVar), rf.fieldName));
          if (t.subscribed.has(rf.colName)) {
            const bit = tableColBits.get(t.index)!.get(rf.colName)!;
            const pVar = `__prevM${suffix}_${fIdx}`;
            const nVar = `__nextM${suffix}_${fIdx}`;
            const valDiff = isExactInequalitySafe(rf.type)
              ? b.binary("!==", b.id(pVar), b.id(nVar))
              : b.unary("!", b.call(b.memberChain("Object", "is"), [b.id(pVar), b.id(nVar)]));
            const changeBody: AstNode[] = [
              b.exprStmt(
                b.assign(b.idx(b.memberChain(t.archVar, "cols", `${rf.colName}__prev`), "__r"), b.id(pVar)),
              ),
              b.exprStmt(
                b.assign(b.idx(b.memberChain(t.archVar, "cols", rf.colName), "__r"), b.id(nVar)),
              ),
              b.exprStmt(b.assign(b.id(`__vm${bit.wordIdx}`), b.lit(bit.bitMask), "|=")),
            ];
            if (shouldUpdateDm(bit.wordIdx)) {
              changeBody.push(
                b.exprStmt(
                  b.assign(b.id(`__dm_${t.index}_${bit.wordIdx}`), b.lit(bit.bitMask), "|="),
                ),
              );
            }
            out.push(
              b.varDecl("const", pVar, b.idx(b.memberChain(t.archVar, "cols", rf.colName), "__r")),
              b.varDecl("const", nVar, coercedNode),
              b.ifStmt(valDiff, changeBody),
            );
          } else {
            out.push(
              b.exprStmt(
                b.assign(b.idx(b.memberChain(t.archVar, "cols", rf.colName), "__r"), coercedNode),
                hs.loc,
              ),
            );
          }
        }
      } else {
        const coercedNode = hs.sysAst
          ? coerceExprAst(hs.type!, cloneAst(hs.sysAst))
          : stampLocTree(parseJsExpr(coerceExpr(hs.type!, hs.sysCode)), hs.loc);
        if (t.subscribed.has(hs.colName!)) {
          const bit = tableColBits.get(t.index)!.get(hs.colName!)!;
          const pVar = `__prevM${suffix}`;
          const nVar = `__nextM${suffix}`;
          const valDiff = isExactInequalitySafe(hs.type!)
            ? b.binary("!==", b.id(pVar), b.id(nVar))
            : b.unary("!", b.call(b.memberChain("Object", "is"), [b.id(pVar), b.id(nVar)]));
          const changeBody: AstNode[] = [
            b.exprStmt(
              b.assign(b.idx(b.memberChain(t.archVar, "cols", `${hs.colName}__prev`), "__r"), b.id(pVar)),
            ),
            b.exprStmt(
              b.assign(b.idx(b.memberChain(t.archVar, "cols", hs.colName!), "__r"), b.id(nVar)),
            ),
            b.exprStmt(b.assign(b.id(`__vm${bit.wordIdx}`), b.lit(bit.bitMask), "|=")),
          ];
          if (shouldUpdateDm(bit.wordIdx)) {
            changeBody.push(
              b.exprStmt(
                b.assign(b.id(`__dm_${t.index}_${bit.wordIdx}`), b.lit(bit.bitMask), "|="),
              ),
            );
          }
          out.push(
            b.varDecl("const", pVar, b.idx(b.memberChain(t.archVar, "cols", hs.colName!), "__r")),
            b.varDecl("const", nVar, coercedNode),
            b.ifStmt(valDiff, changeBody),
          );
        } else {
          out.push(
            b.exprStmt(
              b.assign(b.idx(b.memberChain(t.archVar, "cols", hs.colName!), "__r"), coercedNode),
              hs.loc,
            ),
          );
        }
      }
      return out;
    };

    // ========================================================================
    // M2: Steady-State Columnar Fast Path
    // ========================================================================
    if (opDepMasks.size > 0) {
      const branchDepMasks = collectTransitiveBranchDepMasks(seg, t, segments, tableColBits);
      const steadyGroups = planSteadyGroups(seg, t, segTracksHostDirty, tableColBits);

      const steadyCondNodes: AstNode[] = [
        b.unary("!", b.id(`${t.name}_hasLifecycle`)),
        ...[...branchDepMasks.values()].map((m) =>
          b.binary(
            "===",
            b.binary("&", b.id(`${tables[m.tableIdx].name}_deltaColMask${m.wordIdx}`), b.lit(m.mask)),
            b.lit(0),
          ),
        ),
      ];
      const steadyCond = b.foldLogical("&&", steadyCondNodes);

      if (steadyGroups.length === 0) {
        opBody.push(b.ifStmt(steadyCond, b.ret()));
      } else {
        const useSparseGroupDispatch = steadyGroups.length >= SPARSE_OP_GROUP_THRESHOLD;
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
                for (const w of st.hookStep.inlineStagedWords) steadyInlineStagedWords.add(w);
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

        const opHasRowSel = tableHasRowSel(t);
        const opHasSinkSel = segHasSinkSel(seg);

        const emitSteadyGroupBodyAst = (
          g: SteadyGroup,
          updateLocalDm: boolean,
        ): AstNode[] => {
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

          const emitRowLoopAst = (loopMode: "full" | "sparse"): AstNode[] => {
            const rowDiff = emitDepDiffAst(ctx, g.deps, t.index);
            const preLoop: AstNode[] = [];
            if (gUsesId) {
              preLoop.push(
                b.varDecl("const", "__rowToId", b.memberChain(t.archVar, "rowToId")),
                b.varDecl("const", "__gen", b.memberChain(t.archVar, "gen")),
              );
            }
            if (loopMode === "sparse") {
              preLoop.push(
                b.varDecl("const", "__dRows", b.memberChain(`${t.name}_deltaSel`, "rows")),
                b.varDecl("const", "__dCnt", b.memberChain(`${t.name}_deltaSel`, "count")),
              );
            }

            const innerIfBody: AstNode[] = [];
            if (gUsesId) {
              innerIfBody.push(
                b.varDecl("const", "__id", b.idx(b.id("__rowToId"), "__r")),
                b.varDecl("const", "__myGen", b.idx(b.id("__gen"), "__id")),
              );
            }
            const trackSparseRowWrite =
              loopMode === "sparse" && opHasRowSel && gHasSelfInlineWrite;
            if (trackSparseRowWrite) {
              innerIfBody.push(
                b.varDecl("const", "__hadDirty", b.id("__dirty")),
                b.exprStmt(b.assign(b.id("__dirty"), b.lit(false))),
              );
            }
            for (let sIdx = 0; sIdx < nonSinkSteps.length; sIdx++) {
              const st = nonSinkSteps[sIdx];
              const hs = st.hookStep!;
              if (st.kind === "memo") {
                innerIfBody.push(
                  ...emitMemoStepAst(
                    hs,
                    sIdx,
                    (wIdx) => updateLocalDm && steadyLocalDeltaKeys.has(`${t.index}:${wIdx}`),
                  ),
                );
              } else {
                const effStmts = hs.sysStmts
                  ? cloneAst(hs.sysStmts)
                  : parseJsStmts(hs.sysCode).map((s) => stampLocTree(s, hs.loc));
                if (wrapEffects) {
                  innerIfBody.push(b.block(effStmts));
                } else {
                  innerIfBody.push(...effStmts);
                }
              }
            }
            if (trackSparseRowWrite) {
              innerIfBody.push(
                b.ifStmt(
                  b.id("__dirty"),
                  [
                    b.exprStmt(
                      b.call(b.memberChain(`${t.name}_stagedSel`, "mark"), [
                        b.id("__r"),
                        b.id("__count"),
                      ]),
                    ),
                  ],
                  [b.exprStmt(b.assign(b.id("__dirty"), b.id("__hadDirty")))],
                ),
              );
            }
            if (gHasSinkDirty) {
              for (const [dCol, mask] of sinkDirtyMerged) {
                const singleBitWord =
                  tableDirtyWordPropCount.get(`${t.index}:${dCol}`) === 1;
                innerIfBody.push(
                  b.exprStmt(
                    singleBitWord
                      ? b.assign(b.idx(b.memberChain(t.archVar, "cols", dCol), "__r"), b.lit(1))
                      : b.assign(
                          b.idx(b.memberChain(t.archVar, "cols", dCol), "__r"),
                          b.lit(mask),
                          "|=",
                        ),
                  ),
                );
              }
              innerIfBody.push(b.exprStmt(b.assign(b.id("__segHostDirty"), b.lit(true))));
              if (loopMode === "sparse" && opHasSinkSel) {
                innerIfBody.push(
                  b.exprStmt(
                    b.call(b.memberChain(`${seg.name}_sinkSel`, "mark"), [
                      b.id("__r"),
                      b.id("__count"),
                    ]),
                  ),
                );
              }
            }

            const loopBody: AstNode[] = [];
            if (loopMode === "sparse") {
              loopBody.push(b.varDecl("const", "__r", b.idx(b.id("__dRows"), "__di")));
            }
            if (g.guard) {
              loopBody.push(
                b.ifStmt(
                  b.binary(
                    "!==",
                    b.idx(b.memberChain(t.archVar, "cols", g.guard.branchId), "__r"),
                    b.lit(g.guard.state),
                  ),
                  b.cont(),
                ),
              );
            }
            loopBody.push(b.ifStmt(rowDiff, innerIfBody));

            const forNode =
              loopMode === "sparse"
                ? b.forRange("__di", "__dCnt", loopBody)
                : b.forRange("__r", "__count", loopBody);

            const hoistedGroup = hoistLoopAccessesAst([forNode]);
            const cseGroupBody = applyParentRowCSEAst(
              tables,
              t,
              hoistedGroup.body,
              hoistedGroup.decls,
            );
            const finalGroupBody = applySingletonRootFastPathAst(
              tables,
              t,
              hoistedGroup.decls,
              cseGroupBody,
            );

            const postLoop: AstNode[] = [];
            if (loopMode === "full") {
              if (opHasRowSel && gSubMemoBits.length > 0) {
                const vmChecks = gSubMemoBits.map((bm) =>
                  b.binary("!==", b.binary("&", b.id(`__vm${bm.wordIdx}`), b.lit(bm.bitMask)), b.lit(0)),
                );
                postLoop.push(
                  b.ifStmt(
                    b.foldLogical("||", vmChecks),
                    b.exprStmt(b.call(b.memberChain(`${t.name}_deltaSel`, "markAll"))),
                  ),
                );
              }
              if (opHasSinkSel && gHasSinkDirty) {
                postLoop.push(
                  b.ifStmt(
                    b.id("__segHostDirty"),
                    b.exprStmt(b.call(b.memberChain(`${seg.name}_sinkSel`, "markAll"))),
                  ),
                );
              }
            }
            return [...preLoop, ...hoistedGroup.decls, ...finalGroupBody, ...postLoop];
          };

          const ancestorDeps = g.deps.filter((d) => d.tableIdx !== t.index);
          const selfDeps = g.deps.filter((d) => d.tableIdx === t.index);
          if (opHasRowSel && selfDeps.length > 0) {
            const ancMasks = collectDepMasks(ancestorDeps, tableColBits);
            const sparseConds: AstNode[] = [
              b.unary("!", b.memberChain(`${t.name}_deltaSel`, "all")),
              ...[...ancMasks.values()].map((m) =>
                b.binary(
                  "===",
                  b.binary("&", b.id(`${tables[m.tableIdx].name}_deltaColMask${m.wordIdx}`), b.lit(m.mask)),
                  b.lit(0),
                ),
              ),
            ];
            return [
              b.ifStmt(
                b.foldLogical("&&", sparseConds),
                emitRowLoopAst("sparse"),
                emitRowLoopAst("full"),
              ),
            ];
          }
          return emitRowLoopAst("full");
        };

        const steadyIfBody: AstNode[] = [];
        if (steadyUsesDirty) {
          steadyIfBody.push(b.varDecl("let", "__dirty", b.lit(false)));
        }
        for (const w of [...steadyInlineStagedWords].sort((a, c) => a - c)) {
          steadyIfBody.push(b.varDecl("let", `__sm${w}`, b.lit(0)));
        }
        for (const w of [...steadyViewMaskWords].sort((a, c) => a - c)) {
          steadyIfBody.push(b.varDecl("let", `__vm${w}`, b.lit(0)));
        }
        for (const { tableIdx, wordIdx } of steadyLocalDeltaKeys.values()) {
          steadyIfBody.push(
            b.varDecl(
              "let",
              `__dm_${tableIdx}_${wordIdx}`,
              b.id(`${tables[tableIdx].name}_deltaColMask${wordIdx}`),
            ),
          );
        }
        if (steadyTracksHostDirty) {
          steadyIfBody.push(b.varDecl("let", "__segHostDirty", b.lit(false)));
        }

        if (useSparseGroupDispatch) {
          const groupWords = Math.ceil(steadyGroups.length / 30);
          for (let hw = 0; hw < groupWords; hw++) {
            steadyIfBody.push(b.varDecl("let", `__hm${hw}`, b.lit(0)));
          }

          const selfProducedMemoGroupIdx = new Map<string, number>();
          for (let gIdx = 0; gIdx < steadyGroups.length; gIdx++) {
            for (const st of steadyGroups[gIdx].steps) {
              const writes = st.writesSelfMemos ?? (st.writesSelfMemo ? [st.writesSelfMemo] : []);
              for (const wCol of writes) {
                selfProducedMemoGroupIdx.set(wCol, gIdx);
              }
            }
          }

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

          const buildHmOrStmts = (targets: Map<number, number>): AstNode[] =>
            [...targets.entries()]
              .sort((a, c) => a[0] - c[0])
              .map(([hw, mask]) =>
                b.exprStmt(b.assign(b.id(`__hm${hw}`), b.lit(mask), "|=")),
              );

          for (const entry of colToGroupMasks.values()) {
            const srcMaskId = `${tables[entry.tableIdx].name}_deltaColMask${entry.wordIdx}`;
            if (entry.byBitPos.size < 4) {
              for (const [bitPos, targets] of [...entry.byBitPos.entries()].sort((a, c) => a[0] - c[0])) {
                steadyIfBody.push(
                  b.ifStmt(
                    b.binary("!==", b.binary("&", b.id(srcMaskId), b.lit(1 << bitPos)), b.lit(0)),
                    buildHmOrStmts(targets),
                  ),
                );
              }
            } else {
              const cases = [...entry.byBitPos.entries()]
                .sort((a, c) => a[0] - c[0])
                .map(([bitPos, targets]) =>
                  b.switchCase(b.lit(bitPos), [...buildHmOrStmts(targets), b.brk()]),
                );
              steadyIfBody.push(
                b.block([
                  b.varDecl("let", "__cw", b.binary("&", b.id(srcMaskId), b.lit(entry.relevantMask))),
                  b.whileLoop(b.binary("!==", b.id("__cw"), b.lit(0)), [
                    b.varDecl("const", "__cb", b.binary("&", b.id("__cw"), b.unary("-", b.id("__cw")))),
                    b.exprStmt(b.assign(b.id("__cw"), b.id("__cb"), "^=")),
                    b.switchStmt(
                      b.binary("-", b.lit(31), b.call(b.memberChain("Math", "clz32"), [b.id("__cb")])),
                      cases,
                    ),
                  ]),
                ]),
              );
            }
          }

          for (let hw = 0; hw < groupWords; hw++) {
            const startIdx = hw * 30;
            const endIdx = Math.min(steadyGroups.length, startIdx + 30);
            const cases: AstNode[] = [];
            for (let gIdx = startIdx; gIdx < endIdx; gIdx++) {
              const localIdx = gIdx - startIdx;
              const g = steadyGroups[gIdx];
              const caseBody = emitSteadyGroupBodyAst(g, false);
              for (const st of g.steps) {
                const writes = st.writesSelfMemos ?? (st.writesSelfMemo ? [st.writesSelfMemo] : []);
                for (const wCol of writes) {
                  const targets = memoToGroupMasks.get(wCol);
                  if (!targets || targets.size === 0) continue;
                  const bit = tableColBits.get(t.index)!.get(wCol)!;
                  caseBody.push(
                    b.ifStmt(
                      b.binary("!==", b.binary("&", b.id(`__vm${bit.wordIdx}`), b.lit(bit.bitMask)), b.lit(0)),
                      buildHmOrStmts(targets),
                    ),
                  );
                }
              }
              cases.push(b.switchCase(b.lit(localIdx), [b.block([...caseBody, b.brk()])]));
            }
            steadyIfBody.push(
              b.whileLoop(b.binary("!==", b.id(`__hm${hw}`), b.lit(0)), [
                b.varDecl(
                  "const",
                  "__hb",
                  b.binary("&", b.id(`__hm${hw}`), b.unary("-", b.id(`__hm${hw}`))),
                ),
                b.exprStmt(b.assign(b.id(`__hm${hw}`), b.id("__hb"), "^=")),
                b.switchStmt(
                  b.binary("-", b.lit(31), b.call(b.memberChain("Math", "clz32"), [b.id("__hb")])),
                  cases,
                ),
              ]),
            );
          }
        } else {
          for (const g of steadyGroups) {
            const needOuterMaskCheck = !sameMaskMap(g.depMasks, opDepMasks);
            const gStmts = emitSteadyGroupBodyAst(g, true);
            if (needOuterMaskCheck) {
              const maskChecks = [...g.depMasks.values()].map((m) =>
                b.binary(
                  "!==",
                  b.binary("&", b.id(`__dm_${m.tableIdx}_${m.wordIdx}`), b.lit(m.mask)),
                  b.lit(0),
                ),
              );
              steadyIfBody.push(b.ifStmt(b.foldLogical("||", maskChecks), gStmts));
            } else if (steadyGroups.length > 1) {
              steadyIfBody.push(b.block(gStmts));
            } else {
              steadyIfBody.push(...gStmts);
            }
          }
        }

        for (const w of [...steadyInlineStagedWords].sort((a, c) => a - c)) {
          steadyIfBody.push(
            b.ifStmt(
              b.binary("!==", b.id(`__sm${w}`), b.lit(0)),
              b.exprStmt(b.assign(b.id(`${t.name}_stagedColMask${w}`), b.id(`__sm${w}`), "|=")),
            ),
          );
        }
        for (const w of [...steadyViewMaskWords].sort((a, c) => a - c)) {
          steadyIfBody.push(
            b.ifStmt(b.binary("!==", b.id(`__vm${w}`), b.lit(0)), [
              b.exprStmt(b.assign(b.id(`${t.name}_deltaColMask${w}`), b.id(`__vm${w}`), "|=")),
              b.exprStmt(b.assign(b.id(`${t.name}_prevDeltaColMask${w}`), b.id(`__vm${w}`), "|=")),
            ]),
          );
        }
        if (steadyTracksHostDirty) {
          steadyIfBody.push(
            b.ifStmt(
              b.id("__segHostDirty"),
              b.exprStmt(b.assign(b.id(`${seg.name}_hasHostDirty`), b.lit(true))),
            ),
          );
        }
        if (steadyUsesDirty) {
          steadyIfBody.push(b.ifStmt(b.id("__dirty"), b.exprStmt(b.call("scheduleFlush"))));
        }
        steadyIfBody.push(b.ret());
        opBody.push(b.ifStmt(steadyCond, steadyIfBody));
      }
    }

    // Lifecycle Slow Path
    opBody.push(
      b.varDecl("const", "cols", b.memberChain(t.archVar, "cols")),
      b.varDecl("const", "col___state", b.memberChain("cols", "__state")),
      b.varDecl("let", "__dirty", b.lit(false)),
    );
    for (const w of [...inlineStagedWords].sort((a, c) => a - c)) {
      opBody.push(b.varDecl("let", `__sm${w}`, b.lit(0)));
    }
    for (const w of [...viewMaskWords].sort((a, c) => a - c)) {
      opBody.push(b.varDecl("let", `__vm${w}`, b.lit(0)));
    }
    for (const { tableIdx, wordIdx } of localDeltaKeys.values()) {
      opBody.push(
        b.varDecl(
          "let",
          `__dm_${tableIdx}_${wordIdx}`,
          b.id(`${tables[tableIdx].name}_deltaColMask${wordIdx}`),
        ),
      );
    }
    if (segTracksHostDirty) {
      opBody.push(b.varDecl("let", "__segHostDirty", b.lit(false)));
    }

    const loopUsesId =
      seg.hookSteps.some((s) => s.usesId) ||
      stmtsUseId(seg.initStmts) ||
      [...seg.branchInitStmts.values()].some(
        (bi) => stmtsUseId(bi.then) || stmtsUseId(bi.else),
      );
    if (loopUsesId) {
      opBody.push(
        b.varDecl("const", "__rowToId", b.memberChain(t.archVar, "rowToId")),
        b.varDecl("const", "__gen", b.memberChain(t.archVar, "gen")),
      );
    }

    const sysLoopBody: AstNode[] = [
      b.varDecl("const", "__st", b.idx(b.id("col___state"), "__r")),
      b.ifStmt(b.binary("===", b.id("__st"), b.lit(3)), b.cont()),
    ];
    if (loopUsesId) {
      sysLoopBody.push(
        b.varDecl("const", "__id", b.idx(b.id("__rowToId"), "__r")),
        b.varDecl("const", "__myGen", b.idx(b.id("__gen"), "__id")),
      );
    }

    // Case A: Newly inserted row (__st === 1)
    const st1Body: AstNode[] = [];
    if (seg.initStmts.length > 0) {
      st1Body.push(...cloneAst(seg.initStmts));
    }
    for (const bid of seg.branchIds) {
      const br = t.branches.find((x) => x.id === bid)!;
      const pCond = emitGuardConditionAst(t, br.parentGuard);
      st1Body.push(
        b.exprStmt(
          b.assign(
            b.idx(b.memberChain("cols", br.id), "__r"),
            b.cond(
              pCond,
              b.cond(
                br.testSysAst ? cloneAst(br.testSysAst) : parseJsExpr(br.testSysExpr),
                b.lit(1),
                b.lit(br.hasAlternate ? 2 : 0),
              ),
              b.lit(0),
            ),
          ),
        ),
        b.exprStmt(b.assign(b.idx(b.memberChain("cols", `${br.id}__prev`), "__r"), b.lit(0))),
      );
      const bInit = seg.branchInitStmts.get(bid);
      if (bInit && bInit.then.length > 0) {
        st1Body.push(
          b.ifStmt(
            b.binary("===", b.idx(b.memberChain("cols", br.id), "__r"), b.lit(1)),
            cloneAst(bInit.then),
          ),
        );
      }
      if (bInit && bInit.else.length > 0) {
        st1Body.push(
          b.ifStmt(
            b.binary("===", b.idx(b.memberChain("cols", br.id), "__r"), b.lit(2)),
            cloneAst(bInit.else),
          ),
        );
      }
    }
    if (t.isLoop) {
      for (const childT of tables) {
        if (
          !childT.isLoop ||
          childT.loopGuard ||
          childT.listOwnerTableIdx !== t.index ||
          !childT.listColName
        ) {
          continue;
        }
        if (!seg.initializedLists.has(childT.listColName)) continue;
        const cItemBody: AstNode[] = [
          b.varDecl(
            "const",
            "__existEid",
            b.call(b.memberChain(`${childT.name}_itemToEntity`, "get"), [
              b.memberChain("__item", "id"),
            ]),
          ),
          b.ifStmt(
            b.foldLogical("&&", [
              b.binary("!==", b.id("__existEid"), b.id("undefined")),
              b.binary("!==", b.idx(b.memberChain(childT.archVar, "alive"), "__existEid"), b.lit(0)),
              b.binary(
                "!==",
                b.idx(
                  b.memberChain(childT.archVar, "cols", "__state"),
                  b.idx(b.memberChain(childT.archVar, "idToRow"), "__existEid"),
                ),
                b.lit(3),
              ),
            ]),
            b.cont(),
          ),
          b.varDecl("const", "__eid", b.call(b.memberChain(childT.archVar, "alloc"))),
          b.varDecl("const", "__cr", b.idx(b.memberChain(childT.archVar, "idToRow"), "__eid")),
          b.exprStmt(
            b.call(b.memberChain(`${childT.name}_itemToEntity`, "set"), [
              b.memberChain("__item", "id"),
              b.id("__eid"),
            ]),
          ),
          b.exprStmt(
            b.assign(b.idx(b.memberChain(childT.archVar, "cols", "__parentId"), "__cr"), b.id("__pid")),
          ),
          ...emitAncestorIdCopiesAst(childT, t, "__cr", "__r"),
          b.exprStmt(
            b.assign(
              b.idx(b.memberChain(childT.archVar, "cols", "__listItemId"), "__cr"),
              b.memberChain("__item", "id"),
            ),
          ),
        ];
        for (const f of childT.itemFields ?? []) {
          cItemBody.push(
            b.exprStmt(
              b.assign(
                b.idx(b.memberChain(childT.archVar, "cols", `__item_${f.name}`), "__cr"),
                parseJsExpr(coerceExpr(f.type, `__item.${f.name}`)),
              ),
            ),
          );
        }
        for (let w = 0; w < (tableDirtyWords.get(childT.index) ?? 0); w++) {
          cItemBody.push(
            b.exprStmt(
              b.assign(
                b.idx(b.memberChain(childT.archVar, "cols", `__hostDirty${w}`), "__cr"),
                b.lit(0),
              ),
            ),
          );
        }
        cItemBody.push(
          b.exprStmt(b.assign(b.idx(b.memberChain(childT.archVar, "cols", "__state"), "__cr"), b.lit(1))),
          b.exprStmt(b.assign(b.id(`${childT.name}_hasLifecycle`), b.lit(true))),
        );
        st1Body.push(
          b.block([
            b.varDecl("const", "__pid", b.idx(b.memberChain(t.archVar, "rowToId"), "__r")),
            b.varDecl(
              "const",
              "__lst",
              b.idx(b.memberChain(t.archVar, "cols", childT.listColName), "__r"),
            ),
            b.ifStmt(b.id("__lst"), [b.forOf("__item", b.id("__lst"), cItemBody)]),
          ]),
        );
      }
    }
    if (isLastSegOfTable) {
      st1Body.push(b.exprStmt(b.assign(b.idx(b.memberChain("cols", "__state"), "__r"), b.lit(2))));
    }
    st1Body.push(b.cont());
    sysLoopBody.push(b.ifStmt(b.binary("===", b.id("__st"), b.lit(1)), st1Body));

    const emitSlowMemoUpdate = (step: FlattenedHookStep): AstNode[] => {
      if (step.deps.length === 0) return [];
      const cond = emitDepDiffAst(ctx, step.deps, t.index, opDepMasks);
      return [b.ifStmt(cond, emitMemoStepAst(step, null, () => true))];
    };

    // Case B: Surviving row (__st === 2)
    // 1. Unguarded hooks
    for (const step of seg.hookSteps) {
      if (step.guard) continue;
      if (step.kind === "memo") {
        sysLoopBody.push(...emitSlowMemoUpdate(step));
      } else {
        const cond = emitDepDiffAst(ctx, step.deps, t.index, opDepMasks);
        const effStmts = step.sysStmts
          ? cloneAst(step.sysStmts)
          : parseJsStmts(step.sysCode).map((s) => stampLocTree(s, step.loc));
        sysLoopBody.push(b.ifStmt(cond, effStmts));
      }
    }

    // 2. <If> branches
    for (const bid of seg.branchIds) {
      const br = t.branches.find((x) => x.id === bid)!;
      const pCond = emitGuardConditionAst(t, br.parentGuard);
      const brBlock: AstNode[] = [
        b.varDecl("const", "__prevBr", b.idx(b.memberChain("cols", br.id), "__r")),
        b.exprStmt(b.assign(b.idx(b.memberChain("cols", `${br.id}__prev`), "__r"), b.id("__prevBr"))),
        b.varDecl(
          "const",
          "__nextBr",
          b.cond(
            pCond,
            b.cond(
              br.testSysAst ? cloneAst(br.testSysAst) : parseJsExpr(br.testSysExpr),
              b.lit(1),
              b.lit(br.hasAlternate ? 2 : 0),
            ),
            b.lit(0),
          ),
        ),
        b.exprStmt(b.assign(b.idx(b.memberChain("cols", br.id), "__r"), b.id("__nextBr"))),
      ];

      const emitBranchExitAst = (st: 1 | 2): AstNode => {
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
        const exitBody: AstNode[] = [
          b.exprStmt(b.update("++", b.idx(b.memberChain("cols", branchGenCol(br.id, st)), "__r"))),
        ];
        for (const h of exitHosts) {
          if (!hostHasTableCol(t.index, h.colName)) continue;
          if (useTemplateFeature && hostTemplateMemberToRootKey.has(`${t.index}:${h.colName}`)) {
            exitBody.push(
              b.exprStmt(b.assign(b.idx(b.memberChain("cols", h.colName), "__r"), b.lit(null))),
            );
          } else {
            exitBody.push(
              b.ifStmt(
                b.binary("!==", b.idx(b.memberChain("cols", h.colName), "__r"), b.lit(null)),
                [
                  b.exprStmt(
                    b.call(b.memberChain(`${t.name}_pendingRemoveHosts`, "push"), [
                      b.idx(b.memberChain("cols", h.colName), "__r"),
                    ]),
                  ),
                  b.exprStmt(b.assign(b.idx(b.memberChain("cols", h.colName), "__r"), b.lit(null))),
                ],
              ),
            );
          }
        }
        for (let idx = exitResources.length - 1; idx >= 0; idx--) {
          const { ownerSeg, resource: r } = exitResources[idx];
          const w = Math.floor(r.resIdx / 30);
          const bit = 1 << (r.resIdx % 30);
          exitBody.push(
            b.ifStmt(
              b.binary("&", b.idx(b.memberChain("cols", `__resAlive${w}`), "__r"), b.lit(bit)),
              [
                b.exprStmt(
                  b.assign(
                    b.idx(b.memberChain("cols", `__resAlive${w}`), "__r"),
                    b.unary("~", b.lit(bit)),
                    "&=",
                  ),
                ),
                b.exprStmt(
                  b.call(b.memberChain(`${ownerSeg.name}_pendingResources`, "push"), [
                    b.lit(r.resIdx),
                    b.id("__r"),
                    b.idx(b.memberChain("cols", r.colName), "__r"),
                  ]),
                ),
                b.exprStmt(b.assign(b.idx(b.memberChain("cols", r.colName), "__r"), b.lit(null))),
              ],
            ),
          );
        }
        exitBody.push(b.exprStmt(b.assign(b.id(`${t.name}_hasLifecycle`), b.lit(true))));
        return b.ifStmt(
          b.logical(
            "&&",
            b.binary("===", b.id("__prevBr"), b.lit(st)),
            b.binary("!==", b.id("__nextBr"), b.lit(st)),
          ),
          exitBody,
        );
      };

      brBlock.push(emitBranchExitAst(1));
      if (br.hasAlternate) brBlock.push(emitBranchExitAst(2));

      const bInit = seg.branchInitStmts.get(bid);
      brBlock.push(
        b.ifStmt(
          b.logical(
            "&&",
            b.binary("!==", b.id("__prevBr"), b.lit(1)),
            b.binary("===", b.id("__nextBr"), b.lit(1)),
          ),
          [
            b.exprStmt(b.assign(b.id(`${t.name}_hasLifecycle`), b.lit(true))),
            ...(bInit && bInit.then.length > 0 ? cloneAst(bInit.then) : []),
          ],
        ),
      );
      if (br.hasAlternate) {
        brBlock.push(
          b.ifStmt(
            b.logical(
              "&&",
              b.binary("!==", b.id("__prevBr"), b.lit(2)),
              b.binary("===", b.id("__nextBr"), b.lit(2)),
            ),
            [
              b.exprStmt(b.assign(b.id(`${t.name}_hasLifecycle`), b.lit(true))),
              ...(bInit && bInit.else.length > 0 ? cloneAst(bInit.else) : []),
            ],
          ),
        );
      }
      sysLoopBody.push(b.block(brBlock));
    }

    // 3. Guarded hooks
    for (const step of seg.hookSteps) {
      if (!step.guard) continue;
      const brId = step.guard.branchId;
      const st = step.guard.state;
      const inner =
        step.kind === "memo"
          ? emitSlowMemoUpdate(step)
          : [
              b.ifStmt(
                emitDepDiffAst(ctx, step.deps, t.index, opDepMasks),
                step.sysStmts
                  ? cloneAst(step.sysStmts)
                  : parseJsStmts(step.sysCode).map((s) => stampLocTree(s, step.loc)),
              ),
            ];
      sysLoopBody.push(
        b.ifStmt(
          b.logical(
            "&&",
            b.binary("===", b.idx(b.memberChain("cols", `${brId}__prev`), "__r"), b.lit(st)),
            b.binary("===", b.idx(b.memberChain("cols", brId), "__r"), b.lit(st)),
          ),
          inner,
        ),
      );
    }

    // 4. Dynamic sink dirty bits
    if (segTracksHostDirty) {
      for (const h of seg.hosts) {
        const dynProps = h.props.filter((p) => Boolean(p.dynamicMeta));
        if (dynProps.length === 0) continue;
        const groups = new Map<
          string,
          { cond: AstNode; dirtyCol: string; mask: number }
        >();
        for (const p of dynProps) {
          const m = p.dynamicMeta!;
          const depKey = p.deps
            .map((d) => `${d.tableIdx}:${d.colName}`)
            .sort()
            .join("|");
          const key = `${m.dirtyColName}::${depKey}`;
          const existing = groups.get(key);
          if (existing) {
            existing.mask |= m.bitMask;
          } else {
            groups.set(key, {
              cond: emitDepDiffAst(ctx, p.deps, t.index, opDepMasks),
              dirtyCol: m.dirtyColName,
              mask: m.bitMask,
            });
          }
        }
        const groupIfs: AstNode[] = [...groups.values()].map((g) => {
          const singleBitWord =
            tableDirtyWordPropCount.get(`${t.index}:${g.dirtyCol}`) === 1;
          return b.ifStmt(g.cond, [
            b.exprStmt(
              singleBitWord
                ? b.assign(b.idx(b.memberChain(t.archVar, "cols", g.dirtyCol), "__r"), b.lit(1))
                : b.assign(
                    b.idx(b.memberChain(t.archVar, "cols", g.dirtyCol), "__r"),
                    b.lit(g.mask),
                    "|=",
                  ),
            ),
            b.exprStmt(b.assign(b.id("__segHostDirty"), b.lit(true))),
          ]);
        });
        if (!h.guard) {
          sysLoopBody.push(...groupIfs);
        } else {
          const brId = h.guard.branchId;
          const st = h.guard.state;
          sysLoopBody.push(
            b.ifStmt(
              b.logical(
                "&&",
                b.binary("===", b.idx(b.memberChain("cols", `${brId}__prev`), "__r"), b.lit(st)),
                b.binary("===", b.idx(b.memberChain("cols", brId), "__r"), b.lit(st)),
              ),
              groupIfs,
            ),
          );
        }
      }
    }

    const hoistedSys = hoistLoopAccessesAst([b.forRange("__r", "__count", sysLoopBody)]);
    const finalSysBody = applyParentRowCSEAst(tables, t, hoistedSys.body, hoistedSys.decls);
    for (const d of hoistedSys.decls) opBody.push(d);
    for (const s of finalSysBody) opBody.push(s);

    for (const w of [...inlineStagedWords].sort((a, c) => a - c)) {
      opBody.push(
        b.ifStmt(
          b.binary("!==", b.id(`__sm${w}`), b.lit(0)),
          b.exprStmt(b.assign(b.id(`${t.name}_stagedColMask${w}`), b.id(`__sm${w}`), "|=")),
        ),
      );
    }
    for (const w of [...viewMaskWords].sort((a, c) => a - c)) {
      opBody.push(
        b.ifStmt(b.binary("!==", b.id(`__vm${w}`), b.lit(0)), [
          b.exprStmt(b.assign(b.id(`${t.name}_deltaColMask${w}`), b.id(`__vm${w}`), "|=")),
          b.exprStmt(b.assign(b.id(`${t.name}_prevDeltaColMask${w}`), b.id(`__vm${w}`), "|=")),
        ]),
      );
    }
    if (tableHasRowSel(t) && viewMaskWords.size > 0) {
      const anyVm = b.foldBinary(
        "|",
        [...viewMaskWords].map((w) => b.id(`__vm${w}`)),
      );
      opBody.push(
        b.ifStmt(
          b.binary("!==", anyVm, b.lit(0)),
          b.exprStmt(b.call(b.memberChain(`${t.name}_deltaSel`, "markAll"))),
        ),
      );
    }
    if (segTracksHostDirty) {
      if (segHasSinkSel(seg)) {
        opBody.push(
          b.ifStmt(b.id("__segHostDirty"), [
            b.exprStmt(b.assign(b.id(`${seg.name}_hasHostDirty`), b.lit(true))),
            b.exprStmt(b.call(b.memberChain(`${seg.name}_sinkSel`, "markAll"))),
          ]),
        );
      } else {
        opBody.push(
          b.ifStmt(
            b.id("__segHostDirty"),
            b.exprStmt(b.assign(b.id(`${seg.name}_hasHostDirty`), b.lit(true))),
          ),
        );
      }
    }
    opBody.push(b.ifStmt(b.id("__dirty"), b.exprStmt(b.call("scheduleFlush"))));

    emitter.stmt(b.varDecl("const", dName, b.call("defineOperator", [b.arrow([], opBody)])));
  }
}
