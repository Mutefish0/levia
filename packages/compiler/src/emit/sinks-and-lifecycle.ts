import {
  b,
  cloneAst,
  parseJsExpr,
  parseJsStmts,
  type AstNode,
} from "../ast-builder.js";
import {
  hoistLoopAccessesAst,
  type FlattenedHost,
  type FlattenedHostProp,
} from "../plan.js";
import type { EmitContext } from "./types.js";
import {
  emitCommittedDiffAst,
  emitCommittedWriteAst,
  emitHostCreateAst,
} from "./helpers.js";

export function emitSinksAndLifecycle(ctx: EmitContext): void {
  const {
    tables,
    segments,
    tableDirtyWordPropCount,
    tableDirtyWordHostCount,
    segHasDynamicHostProps,
    tableHasGuardedHosts,
    segHasGuardedResources,
  } = ctx.optimized;
  const {
    backend,
    backendCtx,
    emitter,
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

  // 5. Stage 4a: registerSink (Convergent External Sink Projection) via ESTree AST
  const emittedPendingHostDrain = new Set<number>();
  for (const seg of segments) {
    const t = tables[seg.tableIdx];
    const hasPendingDrain =
      Boolean(tableHasGuardedHosts.get(t.index)) &&
      !emittedPendingHostDrain.has(t.index);
    if (seg.hosts.length === 0 && !hasPendingDrain) continue;
    if (hasPendingDrain) emittedPendingHostDrain.add(t.index);

    const dName = `__dispose_sink_${seg.index}`;
    disposeNames.push(dName);

    const segTracksHostDirty = Boolean(segHasDynamicHostProps.get(seg.index));
    const sinkBody: AstNode[] = [];

    if (hasPendingDrain) {
      const removePendingStmts = parseJsStmts(
        backend.emitRemoveHost(backendCtx, `${t.name}_pendingRemoveHosts[__i]`),
      );
      sinkBody.push(
        b.ifStmt(
          b.binary(">", b.memberChain(`${t.name}_pendingRemoveHosts`, "length"), b.lit(0)),
          [
            b.forRange("__i", b.memberChain(`${t.name}_pendingRemoveHosts`, "length"), [
              ...(ctx.hmr
                ? [b.ifStmt(b.unary("!", b.call("isHmrPreservingHosts")), removePendingStmts)]
                : removePendingStmts),
            ]),
            b.exprStmt(
              b.assign(b.memberChain(`${t.name}_pendingRemoveHosts`, "length"), b.lit(0)),
            ),
          ],
        ),
      );
    }

    if (seg.hosts.length === 0) {
      emitter.stmt(
        b.varDecl("const", dName, b.call("registerSink", [b.arrow([], sinkBody)])),
      );
      continue;
    }

    sinkBody.push(
      b.varDecl("const", "count", b.memberChain(t.archVar, "count")),
      b.ifStmt(b.binary("===", b.id("count"), b.lit(0)), b.ret()),
    );
    if (segTracksHostDirty) {
      sinkBody.push(
        b.ifStmt(
          b.logical(
            "&&",
            b.unary("!", b.id(`${t.name}_hasLifecycle`)),
            b.unary("!", b.id(`${seg.name}_hasHostDirty`)),
          ),
          b.ret(),
        ),
        b.exprStmt(b.assign(b.id(`${seg.name}_hasHostDirty`), b.lit(false))),
      );
    } else {
      sinkBody.push(b.ifStmt(b.unary("!", b.id(`${t.name}_hasLifecycle`)), b.ret()));
    }

    const emitDynamicPropCommitsAst = (h: FlattenedHost): AstNode[] => {
      const out: AstNode[] = [];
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

        const dColAcc = () => b.idx(b.memberChain(t.archVar, "cols", dCol), "__r");

        if (singleBitWord && propsInWord.length === 1) {
          const p = propsInWord[0];
          const m = p.dynamicMeta!;
          const vVar = `__v${m.propIdx}`;
          const valNode = p.sysAst ? cloneAst(p.sysAst) : parseJsExpr(p.sysCode);
          if (!valNode.loc && p.loc) valNode.loc = p.loc;
          out.push(
            b.ifStmt(b.binary("!==", dColAcc(), b.lit(0)), [
              b.exprStmt(b.assign(dColAcc(), b.lit(0))),
              b.varDecl("const", vVar, valNode),
              b.ifStmt(emitCommittedDiffAst(t, m, b.id(vVar)), [
                emitCommittedWriteAst(t, m, b.id(vVar), p.loc),
                ...parseJsStmts(
                  backend.emitSetProp(backendCtx, {
                    hostExpr: `${t.archVar}.cols.${h.colName}[__r]`,
                    tag: h.tag,
                    propName: p.propName,
                    valueExpr: vVar,
                    isEvent: p.isEvent,
                    phase: "update",
                  }),
                ),
              ]),
            ]),
          );
          continue;
        }

        const hdVar = `__hd_${h.colName}_${dCol}`;
        out.push(
          b.varDecl(
            "const",
            hdVar,
            exclusiveHost ? dColAcc() : b.binary("&", dColAcc(), b.lit(hostMask)),
          ),
        );
        const hdBody: AstNode[] = [
          b.exprStmt(
            exclusiveHost
              ? b.assign(dColAcc(), b.lit(0))
              : b.assign(dColAcc(), b.unary("~", b.lit(hostMask)), "&="),
          ),
        ];
        for (const p of propsInWord) {
          const m = p.dynamicMeta!;
          const vVar = `__v${m.propIdx}`;
          const valNode = p.sysAst ? cloneAst(p.sysAst) : parseJsExpr(p.sysCode);
          if (!valNode.loc && p.loc) valNode.loc = p.loc;
          hdBody.push(
            b.ifStmt(
              b.binary("!==", b.binary("&", b.id(hdVar), b.lit(m.bitMask)), b.lit(0)),
              [
                b.varDecl("const", vVar, valNode),
                b.ifStmt(emitCommittedDiffAst(t, m, b.id(vVar)), [
                  emitCommittedWriteAst(t, m, b.id(vVar), p.loc),
                  ...parseJsStmts(
                    backend.emitSetProp(backendCtx, {
                      hostExpr: `${t.archVar}.cols.${h.colName}[__r]`,
                      tag: h.tag,
                      propName: p.propName,
                      valueExpr: vVar,
                      isEvent: p.isEvent,
                      phase: "update",
                    }),
                  ),
                ]),
              ],
            ),
          );
        }
        out.push(b.ifStmt(b.binary("!==", b.id(hdVar), b.lit(0)), hdBody));
      }
      return out;
    };

    // Fast steady-state commit path when !hasLifecycle and all dynamic hosts are unguarded!
    const allSegHostsUnguarded = seg.hosts.every((h) => !h.guard);
    const useSinkSel = segHasSinkSel(seg);
    if (segTracksHostDirty && allSegHostsUnguarded) {
      const perRowDyn = (): AstNode[] => {
        const res: AstNode[] = [];
        for (const h of seg.hosts) {
          if (h.props.some((p) => Boolean(p.dynamicMeta))) {
            res.push(...emitDynamicPropCommitsAst(h));
          }
        }
        return res;
      };
      const hoistedFast = hoistLoopAccessesAst([b.forRange("__r", "count", perRowDyn())]);
      const fastIfBody: AstNode[] = [];
      if (useSinkSel) {
        const hoistedSparse = hoistLoopAccessesAst([
          b.forRange("__si", "__sCnt", [
            b.varDecl("const", "__r", b.idx(b.id("__sRows"), "__si")),
            ...perRowDyn(),
          ]),
        ]);
        fastIfBody.push(
          b.ifStmt(b.unary("!", b.memberChain(`${seg.name}_sinkSel`, "all")), [
            b.varDecl("const", "__sRows", b.memberChain(`${seg.name}_sinkSel`, "rows")),
            b.varDecl("const", "__sCnt", b.memberChain(`${seg.name}_sinkSel`, "count")),
            ...hoistedSparse.decls,
            ...hoistedSparse.body,
            b.exprStmt(b.call(b.memberChain(`${seg.name}_sinkSel`, "clear"))),
            b.ret(),
          ]),
        );
      }
      fastIfBody.push(...hoistedFast.decls, ...hoistedFast.body);
      if (useSinkSel) {
        fastIfBody.push(b.exprStmt(b.call(b.memberChain(`${seg.name}_sinkSel`, "clear"))));
      }
      fastIfBody.push(b.ret());
      sinkBody.push(b.ifStmt(b.unary("!", b.id(`${t.name}_hasLifecycle`)), fastIfBody));
    }

    sinkBody.push(
      b.varDecl("const", "cols", b.memberChain(t.archVar, "cols")),
      b.varDecl("const", "col___state", b.memberChain("cols", "__state")),
    );
    const commitNeedsId = seg.hosts.some((h) =>
      h.props.some((p) => p.sysCode.includes("__id") || p.sysCode.includes("__myGen")),
    );
    if (commitNeedsId) {
      sinkBody.push(
        b.varDecl("const", "__rowToId", b.memberChain(t.archVar, "rowToId")),
        b.varDecl("const", "__gen", b.memberChain(t.archVar, "gen")),
      );
    }

    const clearMeta =
      seg.index === t.segmentIndices[0]
        ? tableClearContainerMeta.get(t.index)
        : undefined;
    if (clearMeta) {
      const pTable = tables[clearMeta.parentTableIdx];
      const rCol0 = clearMeta.rootHostCols[0];
      sinkBody.push(
        b.varDecl("let", "__clearedAll", b.lit(false)),
        b.ifStmt(b.binary("===", b.memberChain(pTable.archVar, "count"), b.lit(1)), [
          b.varDecl("let", "__hasDel", b.lit(false)),
          b.varDecl("let", "__allMountedDel", b.lit(true)),
          b.forRange("__r", "count", [
            b.ifStmt(
              b.binary("===", b.idx(b.id("col___state"), "__r"), b.lit(3)),
              [b.exprStmt(b.assign(b.id("__hasDel"), b.lit(true)))],
              b.ifStmt(
                b.binary("!==", b.idx(b.memberChain("cols", rCol0), "__r"), b.lit(null)),
                [b.exprStmt(b.assign(b.id("__allMountedDel"), b.lit(false))), b.brk()],
              ),
            ),
          ]),
          b.ifStmt(b.logical("&&", b.id("__hasDel"), b.id("__allMountedDel")), [
            b.varDecl(
              "const",
              "__pHost",
              b.idx(b.memberChain(pTable.archVar, "cols", clearMeta.parentHostCol), 0),
            ),
            b.ifStmt(
              b.binary("!==", b.id("__pHost"), b.lit(null)),
              parseJsStmts(backend.emitClearChildren!(backendCtx, "__pHost")),
            ),
            b.exprStmt(b.assign(b.id("__clearedAll"), b.lit(true))),
          ]),
        ]),
      );
    }

    const batchPlan =
      backend.planCommitBatch?.(backendCtx, {
        scopeId: seg.name,
        isLoop: t.isLoop,
        hasDynamicOrder: Boolean(tableHasGuardedHosts.get(t.index)),
      }) ?? null;
    if (batchPlan && batchPlan.beforeLoop.length > 0) {
      sinkBody.push(...parseJsStmts(batchPlan.beforeLoop.join("\n")));
    }

    const commitLoopBody: AstNode[] = [];
    if (commitNeedsId) {
      commitLoopBody.push(
        b.varDecl("const", "__id", b.idx(b.id("__rowToId"), "__r")),
        b.varDecl("const", "__myGen", b.idx(b.id("__gen"), "__id")),
      );
    }

    const delStmts: AstNode[] = [];
    if (batchPlan?.flushStmt) {
      delStmts.push(...parseJsStmts(batchPlan.flushStmt));
    }
    for (const h of seg.hosts) {
      if (!hostHasTableCol(t.index, h.colName)) continue;
      if (useTemplateFeature && hostTemplateMemberToRootKey.has(`${t.index}:${h.colName}`)) {
        delStmts.push(
          b.exprStmt(b.assign(b.idx(b.memberChain(t.archVar, "cols", h.colName), "__r"), b.lit(null))),
        );
      } else {
        const removeHostStmts = parseJsStmts(
          backend.emitRemoveHost(backendCtx, `${t.archVar}.cols.${h.colName}[__r]`),
        );
        delStmts.push(
          b.ifStmt(
            b.binary("!==", b.idx(b.memberChain(t.archVar, "cols", h.colName), "__r"), b.lit(null)),
            [
              ...(ctx.hmr
                ? [b.ifStmt(b.unary("!", b.call("isHmrPreservingHosts")), removeHostStmts)]
                : removeHostStmts),
              b.exprStmt(
                b.assign(b.idx(b.memberChain(t.archVar, "cols", h.colName), "__r"), b.lit(null)),
              ),
            ],
          ),
        );
      }
    }
    commitLoopBody.push(
      b.ifStmt(b.binary("===", b.idx(b.id("col___state"), "__r"), b.lit(3)), [
        ...(clearMeta ? [b.ifStmt(b.unary("!", b.id("__clearedAll")), delStmts)] : delStmts),
        b.cont(),
      ]),
    );

    for (const h of seg.hosts) {
      const isTmplMember =
        useTemplateFeature && hostTemplateMemberToRootKey.has(`${t.index}:${h.colName}`);
      if (isTmplMember) {
        if (h.props.some((p) => Boolean(p.dynamicMeta))) {
          commitLoopBody.push(
            b.ifStmt(
              b.binary("!==", b.idx(b.memberChain(t.archVar, "cols", h.colName), "__r"), b.lit(null)),
              emitDynamicPropCommitsAst(h),
            ),
          );
        }
        continue;
      }
      const hostColAcc = () => b.idx(b.memberChain(t.archVar, "cols", h.colName), "__r");
      const hasDyn = h.props.some((p) => Boolean(p.dynamicMeta));
      if (!h.guard) {
        commitLoopBody.push(
          b.ifStmt(
            b.binary("===", hostColAcc(), b.lit(null)),
            emitHostCreateAst(ctx, t, h, "commit", batchPlan?.batchVar),
            hasDyn ? emitDynamicPropCommitsAst(h) : null,
          ),
        );
      } else {
        const brId = h.guard.branchId;
        const st = h.guard.state;
        const tmplForRoot = hostTemplatesByRootKey.get(`${t.index}:${h.colName}`);
        const removeAltBody: AstNode[] = [];
        if (batchPlan?.flushStmt) {
          removeAltBody.push(...parseJsStmts(batchPlan.flushStmt));
        }
        const removeAltHostStmts = parseJsStmts(
          backend.emitRemoveHost(backendCtx, `${t.archVar}.cols.${h.colName}[__r]`),
        );
        removeAltBody.push(
          ...(ctx.hmr
            ? [b.ifStmt(b.unary("!", b.call("isHmrPreservingHosts")), removeAltHostStmts)]
            : removeAltHostStmts),
          b.exprStmt(b.assign(hostColAcc(), b.lit(null))),
        );
        if (tmplForRoot) {
          for (const ns of tmplForRoot.nodes) {
            if (ns.host.colName !== h.colName && ns.needsCol) {
              removeAltBody.push(
                b.exprStmt(
                  b.assign(
                    b.idx(b.memberChain(t.archVar, "cols", ns.host.colName), "__r"),
                    b.lit(null),
                  ),
                ),
              );
            }
          }
        }
        commitLoopBody.push(
          b.ifStmt(
            b.binary("===", b.idx(b.memberChain("cols", brId), "__r"), b.lit(st)),
            [
              b.ifStmt(
                b.binary("===", hostColAcc(), b.lit(null)),
                emitHostCreateAst(ctx, t, h, "commit", batchPlan?.batchVar),
                hasDyn ? emitDynamicPropCommitsAst(h) : null,
              ),
            ],
            b.ifStmt(b.binary("!==", hostColAcc(), b.lit(null)), removeAltBody),
          ),
        );
      }
    }

    const hoistedCommit = hoistLoopAccessesAst([b.forRange("__r", "count", commitLoopBody)]);
    sinkBody.push(...hoistedCommit.decls, ...hoistedCommit.body);
    if (batchPlan && batchPlan.afterLoop.length > 0) {
      sinkBody.push(...parseJsStmts(batchPlan.afterLoop.join("\n")));
    }
    if (useSinkSel) {
      sinkBody.push(b.exprStmt(b.call(b.memberChain(`${seg.name}_sinkSel`, "clear"))));
    }

    const topLevelSwapHosts =
      t.isLoop && seg.index === t.segmentIndices[0] && backend.emitSwapHosts
        ? t.hosts.filter((h) => !h.parentHostCol)
        : [];
    if (topLevelSwapHosts.length > 0) {
      sinkBody.push(
        b.ifStmt(b.binary(">", b.memberChain(`${t.name}_pendingSwaps`, "length"), b.lit(0)), [
          b.forStep("__i", b.memberChain(`${t.name}_pendingSwaps`, "length"), 2, [
            b.varDecl("const", "__eA", b.idx(b.id(`${t.name}_pendingSwaps`), "__i")),
            b.varDecl(
              "const",
              "__eB",
              b.idx(b.id(`${t.name}_pendingSwaps`), b.binary("+", b.id("__i"), b.lit(1))),
            ),
            b.ifStmt(
              b.logical(
                "&&",
                b.binary("!==", b.idx(b.memberChain(t.archVar, "alive"), "__eA"), b.lit(0)),
                b.binary("!==", b.idx(b.memberChain(t.archVar, "alive"), "__eB"), b.lit(0)),
              ),
              [
                b.varDecl("const", "__rA", b.idx(b.memberChain(t.archVar, "idToRow"), "__eA")),
                b.varDecl("const", "__rB", b.idx(b.memberChain(t.archVar, "idToRow"), "__eB")),
                b.ifStmt(
                  b.logical(
                    "&&",
                    b.binary("===", b.idx(b.memberChain("cols", "__state"), "__rA"), b.lit(2)),
                    b.binary("===", b.idx(b.memberChain("cols", "__state"), "__rB"), b.lit(2)),
                  ),
                  topLevelSwapHosts.map((h) =>
                    b.ifStmt(
                      b.logical(
                        "&&",
                        b.binary("!==", b.idx(b.memberChain("cols", h.colName), "__rA"), b.lit(null)),
                        b.binary("!==", b.idx(b.memberChain("cols", h.colName), "__rB"), b.lit(null)),
                      ),
                      parseJsStmts(
                        backend.emitSwapHosts!(
                          backendCtx,
                          `cols.${h.colName}[__rA]`,
                          `cols.${h.colName}[__rB]`,
                        ),
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ]),
          b.exprStmt(b.assign(b.memberChain(`${t.name}_pendingSwaps`, "length"), b.lit(0))),
        ]),
      );
    }

    emitter.stmt(b.varDecl("const", dName, b.call("registerSink", [b.arrow([], sinkBody)])));
  }

  // 6. Stage 4b: registerFinalizer via ESTree AST
  for (const seg of segments) {
    const t = tables[seg.tableIdx];
    if (seg.resources.length === 0) continue;
    const dName = `__dispose_finalizer_${seg.index}`;
    disposeNames.push(dName);

    const hasPendingResources = Boolean(segHasGuardedResources.get(seg.index));
    const finBody: AstNode[] = [];

    if (hasPendingResources) {
      const guardedInSeg = seg.resources.filter((r) => Boolean(r.guard));
      let chain: AstNode | null = null;
      for (let gi = guardedInSeg.length - 1; gi >= 0; gi--) {
        const r = guardedInSeg[gi];
        const branchBody: AstNode[] = [];
        if (r.disposeUsesId) {
          branchBody.push(
            b.varDecl("const", "__id", b.idx(b.memberChain(t.archVar, "rowToId"), "__r")),
          );
        }
        if (r.disposeParam) {
          branchBody.push(b.varDecl("const", r.disposeParam, b.id("__resVal")));
        }
        const disposeExec = r.disposeStmts
          ? cloneAst(r.disposeStmts)
          : parseJsStmts(r.disposeCode);
        branchBody.push(
          ...(ctx.hmr && !r.recreateOnHmr
            ? [b.ifStmt(b.unary("!", b.call("isHmrPreservingHosts")), disposeExec)]
            : disposeExec),
        );
        chain = b.ifStmt(
          b.binary("===", b.id("__resIdx"), b.lit(r.resIdx)),
          branchBody,
          chain,
        );
      }
      finBody.push(
        b.ifStmt(
          b.binary(">", b.memberChain(`${seg.name}_pendingResources`, "length"), b.lit(0)),
          [
            b.forStep("__i", b.memberChain(`${seg.name}_pendingResources`, "length"), 3, [
              b.varDecl("const", "__resIdx", b.idx(b.id(`${seg.name}_pendingResources`), "__i")),
              b.varDecl(
                "const",
                "__r",
                b.idx(b.id(`${seg.name}_pendingResources`), b.binary("+", b.id("__i"), b.lit(1))),
              ),
              b.varDecl(
                "const",
                "__resVal",
                b.idx(b.id(`${seg.name}_pendingResources`), b.binary("+", b.id("__i"), b.lit(2))),
              ),
              ...(chain ? [chain] : []),
            ]),
            b.exprStmt(
              b.assign(b.memberChain(`${seg.name}_pendingResources`, "length"), b.lit(0)),
            ),
          ],
        ),
      );
    }

    const anyDisposeUsesId = seg.resources.some((r) => r.disposeUsesId);
    const loopBody: AstNode[] = [
      b.ifStmt(
        b.binary("!==", b.idx(b.memberChain("cols", "__state"), "__r"), b.lit(3)),
        b.cont(),
      ),
    ];
    if (anyDisposeUsesId) {
      loopBody.push(
        b.varDecl("const", "__id", b.idx(b.memberChain(t.archVar, "rowToId"), "__r")),
      );
    }
    for (let ri = seg.resources.length - 1; ri >= 0; ri--) {
      const r = seg.resources[ri];
      const w = Math.floor(r.resIdx / 30);
      const bit = 1 << (r.resIdx % 30);
      const innerBlock: AstNode[] = [];
      if (r.disposeParam) {
        innerBlock.push(b.varDecl("const", r.disposeParam, b.id("__resVal")));
      }
      const disposeExec = r.disposeStmts
        ? cloneAst(r.disposeStmts)
        : parseJsStmts(r.disposeCode);
      innerBlock.push(
        ...(ctx.hmr && !r.recreateOnHmr
          ? [b.ifStmt(b.unary("!", b.call("isHmrPreservingHosts")), disposeExec)]
          : disposeExec),
      );
      loopBody.push(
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
            b.varDecl("const", "__resVal", b.idx(b.memberChain("cols", r.colName), "__r")),
            b.exprStmt(b.assign(b.idx(b.memberChain("cols", r.colName), "__r"), b.lit(null))),
            b.block(innerBlock),
          ],
        ),
      );
    }

    finBody.push(
      b.ifStmt(b.unary("!", b.id(`${t.name}_hasLifecycle`)), b.ret()),
      b.varDecl("const", "count", b.memberChain(t.archVar, "count")),
      b.varDecl("const", "cols", b.memberChain(t.archVar, "cols")),
      b.forRange("__r", "count", loopBody),
    );

    emitter.stmt(b.varDecl("const", dName, b.call("registerFinalizer", [b.arrow([], finBody)])));
  }

  // 7. Stage 4c: registerCompact via ESTree AST
  for (const t of tables) {
    const dName = `__dispose_compact_${t.index}`;
    disposeNames.push(dName);

    const resetBody: AstNode[] = [b.exprStmt(b.call(b.memberChain(t.archVar, "reset")))];
    if (t.isLoop) {
      resetBody.push(b.exprStmt(b.call(b.memberChain(`${t.name}_itemToEntity`, "clear"))));
    }
    const freeLoopBody: AstNode[] = t.isLoop
      ? [
          b.varDecl("const", "__fid", b.idx(b.id("toFree"), "i")),
          b.varDecl("const", "__fr", b.idx(b.memberChain(t.archVar, "idToRow"), "__fid")),
          b.varDecl("const", "__itemId", b.idx(b.memberChain("cols", "__listItemId"), "__fr")),
          b.ifStmt(
            b.binary(
              "===",
              b.call(b.memberChain(`${t.name}_itemToEntity`, "get"), [b.id("__itemId")]),
              b.id("__fid"),
            ),
            b.exprStmt(
              b.call(b.memberChain(`${t.name}_itemToEntity`, "delete"), [b.id("__itemId")]),
            ),
          ),
          b.exprStmt(b.call(b.memberChain(t.archVar, "free"), [b.id("__fid")])),
        ]
      : [b.exprStmt(b.call(b.memberChain(t.archVar, "free"), [b.idx(b.id("toFree"), "i")]))];

    const toFreeIfBody: AstNode[] = [
      b.ifStmt(
        b.binary("===", b.memberChain("toFree", "length"), b.id("__cnt")),
        resetBody,
        [b.forRange("i", b.memberChain("toFree", "length"), freeLoopBody)],
      ),
    ];
    if (tableHasRowSel(t)) {
      toFreeIfBody.push(b.exprStmt(b.call(b.memberChain(`${t.name}_deltaSel`, "markAll"))));
    }

    const compactBody: AstNode[] = [
      ...(ctx.hmr ? [b.ifStmt(b.call("isHmrPreservingHosts"), b.ret())] : []),
      b.ifStmt(b.unary("!", b.id(`${t.name}_hasLifecycle`)), b.ret()),
      b.exprStmt(b.assign(b.id(`${t.name}_hasLifecycle`), b.lit(false))),
      b.varDecl("const", "cols", b.memberChain(t.archVar, "cols")),
      b.varDecl("let", "toFree", b.lit(null)),
      b.varDecl("const", "__stCol", b.memberChain("cols", "__state")),
      b.varDecl("const", "__cnt", b.memberChain(t.archVar, "count")),
      b.forRange("__r", "__cnt", [
        b.ifStmt(b.binary("===", b.idx(b.id("__stCol"), "__r"), b.lit(3)), [
          b.ifStmt(
            b.binary("===", b.id("toFree"), b.lit(null)),
            b.exprStmt(b.assign(b.id("toFree"), b.arr([]))),
          ),
          b.exprStmt(
            b.call(b.memberChain("toFree", "push"), [
              b.idx(b.memberChain(t.archVar, "rowToId"), "__r"),
            ]),
          ),
        ]),
      ]),
      b.ifStmt(b.binary("!==", b.id("toFree"), b.lit(null)), toFreeIfBody),
    ];

    if (t.branches.length > 0) {
      compactBody.push(b.varDecl("const", "__postCnt", b.memberChain(t.archVar, "count")));
      for (const br of t.branches) {
        compactBody.push(
          b.forRange("__r", "__postCnt", [
            b.exprStmt(
              b.assign(
                b.idx(b.memberChain("cols", `${br.id}__prev`), "__r"),
                b.idx(b.memberChain("cols", br.id), "__r"),
              ),
            ),
          ]),
        );
      }
    }

    emitter.stmt(
      b.varDecl("const", dName, b.call("registerCompact", [b.arrow([], compactBody)])),
    );
  }
}
