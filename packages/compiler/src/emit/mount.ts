import {
  b,
  cloneAst,
  parseJsExpr,
  parseJsStmts,
  type AstNode,
} from "../ast-builder.js";
import { coerceExpr } from "../plan.js";
import type { EmitContext } from "./types.js";
import {
  emitAncestorIdCopiesAst,
  emitGuardConditionAst,
  emitHostCreateAst,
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
  const { emitter, useTemplateFeature, tableHasRowSel, disposeNames, hmr } = ctx;
  const { hostTemplateMemberToRootKey } = ctx.templatePlan;

  if (hmr) {
    emitter.stmt(b.varDecl("let", "__hmrSnap", b.lit(null)));
    emitter.stmt(b.varDecl("let", "__hmrCursors", b.lit(null)));
    emitter.stmt(b.varDecl("const", "__hmrMounts", b.arr([])));
  }

  // 8. Mount function for entry component (synchronous initial mount in exact segment order!)
  const mountBody: AstNode[] = [
    b.varDecl("const", "__rootId", b.call(b.memberChain(rootTable.archVar, "alloc"))),
    b.varDecl(
      "const",
      "__rootRow",
      b.idx(b.memberChain(rootTable.archVar, "idToRow"), "__rootId"),
    ),
    b.varDecl(
      "const",
      "__rootGen",
      b.idx(b.memberChain(rootTable.archVar, "gen"), "__rootId"),
    ),
  ];

  for (let w = 0; w < (tableDirtyWords.get(rootTable.index) ?? 0); w++) {
    mountBody.push(
      b.exprStmt(
        b.assign(
          b.idx(b.memberChain(rootTable.archVar, "cols", `__hostDirty${w}`), "__rootRow"),
          b.lit(0),
        ),
      ),
    );
  }
  if (rootComp.propsParam) {
    const pPrefix = `__static_${rootComp.propsParam}$`;
    for (const colName of rootTable.staticCols) {
      if (colName.startsWith(pPrefix)) {
        const propKey = colName.slice(pPrefix.length);
        mountBody.push(
          b.exprStmt(
            b.assign(
              b.idx(b.memberChain(rootTable.archVar, "cols", colName), "__rootRow"),
              b.memberChain(rootComp.propsParam, propKey),
            ),
          ),
        );
      }
    }
  }
  mountBody.push(b.varDecl("let", "__rootHost", b.lit(null)));

  const emitSegInitAndBranches = (
    seg: (typeof segments)[number],
    t: (typeof tables)[number],
    out: AstNode[],
  ): void => {
    if (seg.initStmts.length > 0) {
      out.push(...cloneAst(seg.initStmts));
    }
    for (const bid of seg.branchIds) {
      const br = t.branches.find((x) => x.id === bid)!;
      const pCond = emitGuardConditionAst(t, br.parentGuard);
      out.push(
        b.exprStmt(
          b.assign(
            b.idx(b.memberChain("cols", br.id), "__r"),
            b.cond(
              pCond,
              b.cond(
                br.testMountAst ? cloneAst(br.testMountAst) : parseJsExpr(br.testMountExpr),
                b.lit(1),
                b.lit(br.hasAlternate ? 2 : 0),
              ),
              b.lit(0),
            ),
          ),
        ),
      );
      out.push(
        b.exprStmt(
          b.assign(
            b.idx(b.memberChain("cols", `${br.id}__prev`), "__r"),
            b.idx(b.memberChain("cols", br.id), "__r"),
          ),
        ),
      );
      const bInit = seg.branchInitStmts.get(bid);
      if (bInit && bInit.then.length > 0) {
        out.push(
          b.ifStmt(
            b.binary("===", b.idx(b.memberChain("cols", br.id), "__r"), b.lit(1)),
            cloneAst(bInit.then),
          ),
        );
      }
      if (bInit && bInit.else.length > 0) {
        out.push(
          b.ifStmt(
            b.binary("===", b.idx(b.memberChain("cols", br.id), "__r"), b.lit(2)),
            cloneAst(bInit.else),
          ),
        );
      }
    }
  };

  // Walk segments in fixed BFS order for initial synchronous mount!
  let emittedRootReturnLoc = false;
  for (const seg of segments) {
    const t = tables[seg.tableIdx];
    if (!t.isLoop) {
      const segBlock: AstNode[] = [
        b.varDecl("const", "__id", b.id("__rootId")),
        b.varDecl("const", "__r", b.id("__rootRow")),
        b.varDecl("const", "__myGen", b.id("__rootGen")),
        b.varDecl("const", "cols", b.memberChain(t.archVar, "cols")),
      ];
      emitSegInitAndBranches(seg, t, segBlock);
      for (const h of seg.hosts) {
        if (
          useTemplateFeature &&
          hostTemplateMemberToRootKey.has(`${t.index}:${h.colName}`)
        ) {
          continue;
        }
        const hostCreateLoc =
          !emittedRootReturnLoc && !h.parentHostCol ? rootComp.returnLoc : undefined;
        if (hostCreateLoc) emittedRootReturnLoc = true;
        if (!h.guard) {
          segBlock.push(
            b.block([
              ...emitHostCreateAst(ctx, t, h, "mount", undefined, hostCreateLoc),
              b.ifStmt(
                b.binary("===", b.id("__rootHost"), b.lit(null)),
                b.exprStmt(
                  b.assign(
                    b.id("__rootHost"),
                    b.idx(b.memberChain(t.archVar, "cols", h.colName), "__r"),
                  ),
                ),
              ),
            ]),
          );
        } else {
          segBlock.push(
            b.ifStmt(
              b.binary(
                "===",
                b.idx(b.memberChain("cols", h.guard.branchId), "__r"),
                b.lit(h.guard.state),
              ),
              emitHostCreateAst(ctx, t, h, "mount"),
              [
                b.exprStmt(
                  b.assign(b.idx(b.memberChain("cols", h.colName), "__r"), b.lit(null)),
                ),
              ],
            ),
          );
        }
      }
      mountBody.push(b.block(segBlock));
    } else {
      const isFirstSegOfTable = t.segmentIndices[0] === seg.index;
      const isLastSegOfTable =
        t.segmentIndices[t.segmentIndices.length - 1] === seg.index;
      const ownerTable = tables[t.listOwnerTableIdx!];

      if (isFirstSegOfTable) {
        const prBody: AstNode[] = [];
        if (t.loopGuard) {
          prBody.push(
            b.ifStmt(
              b.binary(
                "!==",
                b.idx(
                  b.memberChain(ownerTable.archVar, "cols", t.loopGuard.branchId),
                  "__pr",
                ),
                b.lit(t.loopGuard.state),
              ),
              b.cont(),
            ),
          );
        }
        prBody.push(
          b.varDecl("const", "__pid", b.idx(b.memberChain(ownerTable.archVar, "rowToId"), "__pr")),
          b.varDecl(
            "const",
            "__lst",
            b.idx(b.memberChain(ownerTable.archVar, "cols", t.listColName!), "__pr"),
          ),
          b.ifStmt(b.unary("!", b.id("__lst")), b.cont()),
        );
        if (t.hasListIndex) {
          prBody.push(b.varDecl("let", "__idx", b.lit(0)));
        }
        const itemBody: AstNode[] = [
          b.varDecl("const", "__id", b.call(b.memberChain(t.archVar, "alloc"))),
          b.varDecl("const", "__r", b.idx(b.memberChain(t.archVar, "idToRow"), "__id")),
          b.exprStmt(
            b.call(b.memberChain(`${t.name}_itemToEntity`, "set"), [
              b.memberChain("__item", "id"),
              b.id("__id"),
            ]),
          ),
          b.exprStmt(
            b.assign(b.idx(b.memberChain(t.archVar, "cols", "__parentId"), "__r"), b.id("__pid")),
          ),
          ...emitAncestorIdCopiesAst(t, ownerTable, "__r", "__pr"),
          b.exprStmt(
            b.assign(
              b.idx(b.memberChain(t.archVar, "cols", "__listItemId"), "__r"),
              b.memberChain("__item", "id"),
            ),
          ),
        ];
        if (t.hasListIndex) {
          itemBody.push(
            b.exprStmt(
              b.assign(
                b.idx(b.memberChain(t.archVar, "cols", "__listIndex"), "__r"),
                b.update("++", b.id("__idx")),
              ),
            ),
          );
        }
        for (const f of t.itemFields ?? []) {
          itemBody.push(
            b.exprStmt(
              b.assign(
                b.idx(b.memberChain(t.archVar, "cols", `__item_${f.name}`), "__r"),
                parseJsExpr(coerceExpr(f.type, `__item.${f.name}`)),
              ),
            ),
          );
        }
        for (let w = 0; w < (tableDirtyWords.get(t.index) ?? 0); w++) {
          itemBody.push(
            b.exprStmt(
              b.assign(b.idx(b.memberChain(t.archVar, "cols", `__hostDirty${w}`), "__r"), b.lit(0)),
            ),
          );
        }
        itemBody.push(
          b.exprStmt(b.assign(b.idx(b.memberChain(t.archVar, "cols", "__state"), "__r"), b.lit(1))),
        );
        prBody.push(b.forOf("__item", b.id("__lst"), itemBody));
        mountBody.push(b.forRange("__pr", b.memberChain(ownerTable.archVar, "count"), prBody));
      }

      const rowBody: AstNode[] = [
        b.varDecl("const", "__id", b.idx(b.memberChain(t.archVar, "rowToId"), "__r")),
        b.varDecl("const", "__myGen", b.idx(b.memberChain(t.archVar, "gen"), "__id")),
        b.varDecl("const", "cols", b.memberChain(t.archVar, "cols")),
      ];
      emitSegInitAndBranches(seg, t, rowBody);
      for (const h of seg.hosts) {
        if (
          useTemplateFeature &&
          hostTemplateMemberToRootKey.has(`${t.index}:${h.colName}`)
        ) {
          continue;
        }
        if (!h.guard) {
          rowBody.push(b.block(emitHostCreateAst(ctx, t, h, "mount")));
        } else {
          rowBody.push(
            b.ifStmt(
              b.binary(
                "===",
                b.idx(b.memberChain("cols", h.guard.branchId), "__r"),
                b.lit(h.guard.state),
              ),
              emitHostCreateAst(ctx, t, h, "mount"),
              [
                b.exprStmt(
                  b.assign(b.idx(b.memberChain("cols", h.colName), "__r"), b.lit(null)),
                ),
              ],
            ),
          );
        }
      }
      if (isLastSegOfTable) {
        rowBody.push(
          b.exprStmt(b.assign(b.idx(b.memberChain("cols", "__state"), "__r"), b.lit(2))),
        );
      }
      mountBody.push(b.forRange("__r", b.memberChain(t.archVar, "count"), rowBody));
    }
  }

  mountBody.push(
    b.exprStmt(
      b.assign(b.idx(b.memberChain(rootTable.archVar, "cols", "__state"), "__rootRow"), b.lit(2)),
    ),
    b.exprStmt(
      b.call("registerRootUnmount", [
        b.arrow([], b.call(`${rootComp.name}_unmount`, [b.id("__rootId")])),
      ]),
    ),
    ...(hmr
      ? [
          b.varDecl("const", "__hmrRemount", b.call("getActiveMountRemount")),
          b.ifStmt(
            b.id("__hmrRemount"),
            b.exprStmt(
              b.call(b.memberChain("__hmrMounts", "push"), [
                b.obj([
                  [
                    "props",
                    rootComp.propsParam
                      ? b.id(rootComp.propsParam)
                      : b.id("undefined"),
                  ],
                  ["remount", b.id("__hmrRemount")],
                ]),
              ]),
            ),
          ),
        ]
      : []),
    b.ret(b.id("__rootHost")),
  );

  const mountFn = b.fnDecl(
    rootComp.name,
    rootComp.propsParam ? [rootComp.propsParam] : [],
    mountBody,
  );
  if (rootComp.loc) mountFn.loc = rootComp.loc;
  emitter.stmt(b.exportDecl(mountFn));

  // Unmount helper for root component
  emitter.stmt(
    b.exportDecl(
      b.fnDecl(`${rootComp.name}_unmount`, ["id"], [
        b.ifStmt(
          b.binary("===", b.idx(b.memberChain(rootTable.archVar, "alive"), "id"), b.lit(0)),
          b.ret(),
        ),
        b.exprStmt(
          b.assign(
            b.idx(
              b.memberChain(rootTable.archVar, "cols", "__state"),
              b.idx(b.memberChain(rootTable.archVar, "idToRow"), "id"),
            ),
            b.lit(3),
          ),
        ),
        b.exprStmt(b.assign(b.id(`${rootTable.name}_hasLifecycle`), b.lit(true))),
        b.exprStmt(b.call("scheduleFlush")),
      ]),
    ),
  );

  // Dispose helper
  const disposeBody: AstNode[] = disposeNames.map((d) => b.exprStmt(b.call(d)));
  for (const t of tables) {
    disposeBody.push(
      b.exprStmt(b.call(b.memberChain(t.archVar, "reset"))),
      b.exprStmt(b.assign(b.id(`${t.name}_hasLifecycle`), b.lit(false))),
    );
    const wordCounts = tableMaskWordCounts.get(t.index)!;
    for (let w = 0; w < wordCounts.baseWords; w++) {
      disposeBody.push(b.exprStmt(b.assign(b.id(`${t.name}_stagedColMask${w}`), b.lit(0))));
    }
    for (let w = 0; w < wordCounts.totalWords; w++) {
      disposeBody.push(
        b.exprStmt(b.assign(b.id(`${t.name}_deltaColMask${w}`), b.lit(0))),
        b.exprStmt(b.assign(b.id(`${t.name}_prevDeltaColMask${w}`), b.lit(0))),
      );
    }
    if (tableHasRowSel(t)) {
      disposeBody.push(
        b.exprStmt(b.call(b.memberChain(`${t.name}_stagedSel`, "clear"))),
        b.exprStmt(b.call(b.memberChain(`${t.name}_deltaSel`, "clear"))),
      );
    }
    if (tableHasGuardedHosts.get(t.index)) {
      disposeBody.push(
        b.exprStmt(
          b.assign(b.memberChain(`${t.name}_pendingRemoveHosts`, "length"), b.lit(0)),
        ),
      );
    }
    for (const segIdx of t.segmentIndices) {
      if (segHasDynamicHostProps.get(segIdx)) {
        disposeBody.push(
          b.exprStmt(b.assign(b.id(`${segments[segIdx].name}_hasHostDirty`), b.lit(false))),
        );
        if (t.isLoop) {
          disposeBody.push(
            b.exprStmt(b.call(b.memberChain(`${segments[segIdx].name}_sinkSel`, "clear"))),
          );
        }
      }
      if (segHasGuardedResources.get(segIdx)) {
        disposeBody.push(
          b.exprStmt(
            b.assign(b.memberChain(`${segments[segIdx].name}_pendingResources`, "length"), b.lit(0)),
          ),
        );
      }
    }
    if (t.isLoop) {
      disposeBody.push(b.exprStmt(b.call(b.memberChain(`${t.name}_itemToEntity`, "clear"))));
      if (t.hosts.some((h) => !h.parentHostCol)) {
        disposeBody.push(
          b.exprStmt(b.assign(b.memberChain(`${t.name}_pendingSwaps`, "length"), b.lit(0))),
        );
      }
    }
  }
  emitter.stmt(b.exportDecl(b.fnDecl(`${rootComp.name}_dispose`, [], disposeBody)));

  if (hmr) {
    const unregisterHooksBody: AstNode[] = disposeNames.map((d) =>
      b.exprStmt(b.call(d)),
    );
    emitter.stmt(
      b.exportDecl(
        b.fnDecl("__levia_hmr_unregister_hooks", [], unregisterHooksBody),
      ),
    );

    const snapBody: AstNode[] = [b.varDecl("const", "__snap", b.obj([]))];
    for (const t of tables) {
      const reusableResources = t.resources.filter(
        (r) => !r.recreateOnHmr && Boolean(r.stableResKey),
      );
      if (
        t.hmrStateBindings.length === 0 &&
        t.hmrListBindings.length === 0 &&
        t.hmrEffectBindings.length === 0 &&
        reusableResources.length === 0 &&
        t.hosts.length === 0
      ) {
        continue;
      }
      const blockStmts: AstNode[] = [
        b.varDecl("const", "__count", b.memberChain(t.archVar, "count")),
        b.varDecl("const", "__states", b.obj([])),
        b.varDecl("const", "__lists", b.obj([])),
        b.varDecl("const", "__effects", b.obj([])),
        b.varDecl("const", "__resources", b.obj([])),
        b.varDecl("const", "__hosts", b.obj([])),
      ];
      for (const st of t.hmrStateBindings) {
        blockStmts.push(
          b.exprStmt(
            b.assign(
              b.idx(b.id("__states"), b.lit(st.logicalKey)),
              b.obj([
                ["type", b.lit(st.type)],
                ["init", b.lit(st.initSig)],
                [
                  "values",
                  b.call(b.memberChain("Array", "from"), [
                    b.call(b.memberChain(t.archVar, "cols", st.colName, "slice"), [
                      b.lit(0),
                      b.id("__count"),
                    ]),
                  ]),
                ],
              ]),
            ),
          ),
        );
      }
      for (const lst of t.hmrListBindings) {
        blockStmts.push(
          ...parseJsStmts(
            `__lists[${JSON.stringify(lst.logicalKey)}] = { init: ${JSON.stringify(lst.initSig)}, values: Array.from({ length: __count }, (_, __r) => { const __l = ${t.archVar}.cols.${lst.colName}[__r]; return __l ? Array.from(__l, ({ id: _id, ...__rest }) => __rest) : []; }) };`,
          ),
        );
      }
      for (const eb of t.hmrEffectBindings) {
        const depsArrExpr = `[${eb.depAccessors.join(", ")}]`;
        blockStmts.push(
          ...parseJsStmts(
            `__effects[${JSON.stringify(eb.logicalKey)}] = { bodySig: ${JSON.stringify(eb.bodySig)}, deps: Array.from({ length: __count }, (_, __r) => ${depsArrExpr}) };`,
          ),
        );
      }
      for (const r of reusableResources) {
        const w = Math.floor(r.resIdx / 30);
        const bit = 1 << (r.resIdx % 30);
        const disposeFnBody: AstNode[] = [];
        if (r.disposeUsesId) {
          disposeFnBody.push(
            b.varDecl(
              "const",
              "__id",
              b.idx(b.memberChain(t.archVar, "rowToId"), "__r"),
            ),
          );
        }
        if (r.disposeParam) {
          disposeFnBody.push(b.varDecl("const", r.disposeParam, b.id("__resVal")));
        }
        disposeFnBody.push(
          ...(r.disposeStmts
            ? cloneAst(r.disposeStmts)
            : parseJsStmts(r.disposeCode)),
        );
        blockStmts.push(
          b.exprStmt(
            b.assign(
              b.idx(b.id("__resources"), b.lit(r.stableResKey!)),
              b.obj([
                ["createSig", b.lit(r.createSig ?? "")],
                ["disposeSig", b.lit(r.disposeSig ?? "")],
                [
                  "values",
                  b.call(b.memberChain("Array", "from"), [
                    b.call(b.memberChain(t.archVar, "cols", r.colName, "slice"), [
                      b.lit(0),
                      b.id("__count"),
                    ]),
                  ]),
                ],
                [
                  "alive",
                  parseJsExpr(
                    `Array.from({ length: __count }, (_, __r) => (${t.archVar}.cols.__resAlive${w}[__r] & ${bit}) !== 0)`,
                  ),
                ],
                ["claimed", parseJsExpr("new Array(__count).fill(false)")],
                ["dispose", b.arrow(["__resVal", "__r"], disposeFnBody)],
              ]),
            ),
          ),
        );
      }
      for (const h of t.hosts) {
        if (!h.stableHostKey) continue;
        const propEntries: string[] = [];
        const eventNames: string[] = [];
        for (const p of h.props) {
          if (p.isEvent) {
            eventNames.push(p.propName);
          } else if (p.dynamicMeta) {
            const readCol = p.dynamicMeta.isBoolCommitted
              ? `Array.from(${t.archVar}.cols.${p.dynamicMeta.committedColName}.slice(0, __count), (__b) => __b !== 0)`
              : `Array.from(${t.archVar}.cols.${p.dynamicMeta.committedColName}.slice(0, __count))`;
            propEntries.push(`__hp[${JSON.stringify(p.propName)}] = ${readCol};`);
          }
        }
        blockStmts.push(
          ...parseJsStmts(`
            {
              const __hp = {};
              ${propEntries.join("\n")}
              __hosts[${JSON.stringify(h.stableHostKey)}] = {
                tag: ${JSON.stringify(h.tag ?? "host")},
                nodes: Array.from(${t.archVar}.cols.${h.colName}.slice(0, __count)),
                props: __hp,
                events: ${JSON.stringify(eventNames)},
                claimed: new Array(__count).fill(false),
              };
            }
          `),
        );
      }
      blockStmts.push(
        b.exprStmt(
          b.assign(
            b.idx(b.id("__snap"), b.lit(t.stableKey)),
            b.obj([
              ["count", b.id("__count")],
              ["states", b.id("__states")],
              ["lists", b.id("__lists")],
              ["effects", b.id("__effects")],
              ["resources", b.id("__resources")],
              ["hosts", b.id("__hosts")],
            ]),
          ),
        ),
      );
      snapBody.push(b.block(blockStmts));
    }
    snapBody.push(b.ret(b.id("__snap")));
    emitter.stmt(b.exportDecl(b.fnDecl("__levia_hmr_snapshot", [], snapBody)));

    const invokeRoot = rootComp.propsParam
      ? `${rootComp.name}(__m.props)`
      : `${rootComp.name}()`;
    emitter.stmts(
      parseJsStmts(`
        export function __levia_hmr_apply(__snap, __mounts, __afterApply) {
          for (let __i = 0; __i < __mounts.length; __i++) {
            const __m = __mounts[__i];
            __m.remount(() => {
              __hmrSnap = __snap;
              __hmrCursors = new Map();
              try {
                return ${invokeRoot};
              } finally {
                __hmrSnap = null;
                __hmrCursors = null;
              }
            }, __m.beforeMount);
          }
          for (const __tk in __snap) {
            const __th = __snap[__tk]?.hosts;
            if (__th) {
              for (const __hk in __th) {
                const __entry = __th[__hk];
                for (let __ni = 0; __ni < __entry.nodes.length; __ni++) {
                  if (!__entry.claimed[__ni] && __entry.nodes[__ni]) {
                    const __orphan = __entry.nodes[__ni];
                    if (typeof __orphan.remove === "function") __orphan.remove();
                    else __orphan.removed = true;
                  }
                }
              }
            }
            const __tr = __snap[__tk]?.resources;
            if (__tr) {
              for (const __rk in __tr) {
                const __rentry = __tr[__rk];
                for (let __ri = 0; __ri < __rentry.values.length; __ri++) {
                  if (__rentry.alive[__ri] && !__rentry.claimed[__ri]) {
                    __rentry.dispose(__rentry.values[__ri], __ri);
                  }
                }
              }
            }
          }
          if (__afterApply) __afterApply();
        }
        if (import.meta.hot) {
          import.meta.hot.accept((__nextMod) => {
            if (!__nextMod) {
              return;
            }
            if (!__nextMod.__levia_hmr_apply) {
              import.meta.hot.invalidate();
              return;
            }
            const __snap = __levia_hmr_snapshot();
            const __mounts = __hmrMounts.splice(0, __hmrMounts.length);
            if (__mounts.length === 0) {
              ${rootComp.name}_dispose();
              return;
            }
            __mounts[0].beforeMount = () => __levia_hmr_unregister_hooks();
            __nextMod.__levia_hmr_apply(__snap, __mounts, () => ${rootComp.name}_dispose());
          });
        }
      `),
    );
  }
}
