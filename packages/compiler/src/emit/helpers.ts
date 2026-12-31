import { walk } from "estree-walker";
import {
  b,
  cloneAst,
  parseJsExpr,
  parseJsStmts,
  type AstNode,
  type SourceLoc,
} from "../ast-builder.js";
import type { HostGuardIR } from "../ir.js";
import {
  branchGenCol,
  collectDepMasks,
  ensureAncestorIdCol,
  isExactInequalitySafe,
  makeRowAccessExpr,
  sameMaskMap,
  type ColumnRef,
  type DynamicHostPropMeta,
  type FlattenedHost,
  type TableSpec,
} from "../plan.js";
import type { EmitContext } from "./types.js";

export function stampLocTree(node: AstNode, loc?: SourceLoc): AstNode {
  if (!loc) return node;
  walk(node as any, {
    enter(n: any) {
      if (!n.loc) n.loc = loc;
    },
  });
  return node;
}

export function emitAncestorIdCopiesAst(
  childT: TableSpec,
  parentT: TableSpec,
  childRowVar: string,
  parentRowVar: string,
): AstNode[] {
  const out: AstNode[] = [];
  for (const ancIdx of [...childT.ancestorIdCols].sort((a, c) => a - c)) {
    const srcCol =
      parentT.parentTableIdx === ancIdx ? "__parentId" : `__ancId_${ancIdx}`;
    out.push(
      b.exprStmt(
        b.assign(
          b.idx(b.memberChain(childT.archVar, "cols", `__ancId_${ancIdx}`), childRowVar),
          b.idx(b.memberChain(parentT.archVar, "cols", srcCol), parentRowVar),
        ),
      ),
    );
  }
  return out;
}

export function emitDepDiffAst(
  ctx: EmitContext,
  deps: ColumnRef[],
  fromTableIdx: number,
  opDepMasks?: Map<string, { tableIdx: number; wordIdx: number; mask: number }>,
): AstNode {
  const { tables, tableColBits } = ctx.optimized;
  if (deps.length === 0) return b.lit(false);
  const diffNodes: AstNode[] = deps.map((d) => {
    const prevAcc = parseJsExpr(
      makeRowAccessExpr(
        tables,
        d.tableIdx,
        fromTableIdx,
        `${d.colName}__prev`,
        "__r",
        "__id",
        false,
      ),
    );
    const currAcc = parseJsExpr(
      makeRowAccessExpr(
        tables,
        d.tableIdx,
        fromTableIdx,
        d.colName,
        "__r",
        "__id",
        false,
      ),
    );
    return isExactInequalitySafe(d.type)
      ? b.binary("!==", prevAcc, currAcc)
      : b.unary("!", b.call(b.memberChain("Object", "is"), [prevAcc, currAcc]));
  });
  const rowDiff = b.foldLogical("||", diffNodes);

  if (opDepMasks) {
    const stepMasks = collectDepMasks(deps, tableColBits);
    if (stepMasks.size > 0 && !sameMaskMap(stepMasks, opDepMasks)) {
      const maskNodes = [...stepMasks.values()].map((m) =>
        b.binary(
          "!==",
          b.binary("&", b.id(`__dm_${m.tableIdx}_${m.wordIdx}`), b.lit(m.mask)),
          b.lit(0),
        ),
      );
      return b.logical("&&", b.foldLogical("||", maskNodes), rowDiff);
    }
  }
  return rowDiff;
}

export function emitGuardConditionAst(
  table: TableSpec,
  guard: HostGuardIR | undefined,
  colSuffix = "",
): AstNode {
  if (!guard) return b.lit(true);
  return b.binary(
    "===",
    b.idx(b.memberChain(table.archVar, "cols", `${guard.branchId}${colSuffix}`), "__r"),
    b.lit(guard.state),
  );
}

export function emitCommittedDiffAst(
  table: TableSpec,
  meta: DynamicHostPropMeta,
  valNode: AstNode,
): AstNode {
  const colAcc = b.idx(b.memberChain(table.archVar, "cols", meta.committedColName), "__r");
  if (meta.isBoolCommitted) {
    return b.binary("!==", b.binary("!==", colAcc, b.lit(0)), valNode);
  }
  if (
    meta.committedColType === "ref" ||
    meta.committedColType === "f32" ||
    meta.committedColType === "f64"
  ) {
    return b.unary("!", b.call(b.memberChain("Object", "is"), [colAcc, valNode]));
  }
  return b.binary("!==", colAcc, valNode);
}

export function emitCommittedWriteAst(
  table: TableSpec,
  meta: DynamicHostPropMeta,
  valNode: AstNode,
  loc?: SourceLoc,
): AstNode {
  const colAcc = b.idx(b.memberChain(table.archVar, "cols", meta.committedColName), "__r");
  const rhs = meta.isBoolCommitted ? b.cond(valNode, b.lit(1), b.lit(0)) : valNode;
  return b.exprStmt(b.assign(colAcc, rhs), loc);
}

export function emitHostCreateAst(
  ctx: EmitContext,
  table: TableSpec,
  h: FlattenedHost,
  mode: "mount" | "commit",
  batchVar?: string,
  createLoc?: SourceLoc,
): AstNode[] {
  const { tables } = ctx.optimized;
  const { backend, backendCtx, useTemplateFeature } = ctx;
  const { hostTemplatesByRootKey } = ctx.templatePlan;
  const out: AstNode[] = [];

  if (h.guard) {
    const gCol = branchGenCol(h.guard.branchId, h.guard.state);
    out.push(
      b.varDecl(
        "const",
        `__myGen_${h.guard.branchId}`,
        b.idx(b.memberChain(table.archVar, "cols", gCol), "__r"),
      ),
    );
  }

  let parentArg: string | undefined;
  let beforeArg: string | undefined;
  const declaredAncestorRows = new Map<number, string>();
  const ensureAncestorRow = (depth: number): string => {
    const existing = declaredAncestorRows.get(depth);
    if (existing) return existing;
    let targetT = table;
    for (let d = 0; d < depth; d++) {
      targetT = tables[targetT.parentTableIdx!];
    }
    const varName = depth === 1 ? "__pRow" : `__aRow_${targetT.index}`;
    const fkCol = depth === 1 ? "__parentId" : `__ancId_${targetT.index}`;
    out.push(
      b.varDecl(
        "const",
        varName,
        b.idx(
          b.memberChain(targetT.archVar, "idToRow"),
          b.idx(b.memberChain(table.archVar, "cols", fkCol), "__r"),
        ),
      ),
    );
    declaredAncestorRows.set(depth, varName);
    return varName;
  };

  if (h.parentHostCol) {
    parentArg = `${table.archVar}.cols.${h.parentHostCol}[__r]`;
  } else if (table.isLoop) {
    let cur: TableSpec = table;
    let depth = 0;
    while (cur.isLoop && cur.parentTableIdx !== undefined) {
      depth++;
      const pTable = tables[cur.parentTableIdx];
      if (cur.parentHostCol) {
        if (depth >= 2) ensureAncestorIdCol(tables, table.index, pTable.index);
        const aRow = ensureAncestorRow(depth);
        parentArg = `${aRow} >= 0 ? ${pTable.archVar}.cols.${cur.parentHostCol}[${aRow}] : undefined`;
        break;
      }
      cur = pTable;
    }
  }

  if (h.nextSiblingHostCol) {
    beforeArg = `${table.archVar}.cols.${h.nextSiblingHostCol}[__r] ?? undefined`;
  } else if (table.isLoop && !h.parentHostCol) {
    let cur: TableSpec = table;
    let depth = 0;
    while (cur.isLoop && cur.parentTableIdx !== undefined) {
      depth++;
      const pTable = tables[cur.parentTableIdx];
      if (cur.anchorHostCol) {
        if (depth >= 2) ensureAncestorIdCol(tables, table.index, pTable.index);
        const aRow = ensureAncestorRow(depth);
        beforeArg = `${aRow} >= 0 ? (${pTable.archVar}.cols.${cur.anchorHostCol}[${aRow}] ?? undefined) : undefined`;
        break;
      }
      if (cur.parentHostCol) break;
      cur = pTable;
    }
  }

  const pushBackendCode = (
    code: string,
    loc?: SourceLoc,
    onlyFirstStmt = false,
  ) => {
    const stmts = parseJsStmts(code);
    for (let i = 0; i < stmts.length; i++) {
      const st = stmts[i];
      if (loc && (!onlyFirstStmt || i === 0)) {
        out.push(
          onlyFirstStmt
            ? Object.assign(st, { loc: { start: loc.start, end: loc.start } })
            : stampLocTree(st, loc),
        );
      } else {
        out.push(st);
      }
    }
  };

  const pushBackendSetPropAst = (
    hostExpr: string,
    tag: string | undefined,
    propName: string,
    isEvent: boolean,
    expr: string,
    valAst: AstNode,
    fallbackLoc?: SourceLoc,
  ) => {
    if (isEvent && table.isLoop) {
      const directCode = backend.emitSetProp(backendCtx, {
        hostExpr,
        tag,
        propName,
        valueExpr: expr,
        isEvent,
        phase: "mount",
      });
      if (!directCode.includes(expr)) {
        pushBackendCode(directCode, fallbackLoc);
        return;
      }
    }
    const PLACEHOLDER = "__LEVIA_PROP_VAL__";
    const code = backend.emitSetProp(backendCtx, {
      hostExpr,
      tag,
      propName,
      valueExpr: PLACEHOLDER,
      isEvent,
      phase: "mount",
    });
    for (const st of parseJsStmts(code)) {
      let replaced = false;
      const spliced = walk(st as any, {
        enter(node: any) {
          if (node.type === "Identifier" && node.name === PLACEHOLDER) {
            replaced = true;
            this.replace(cloneAst(valAst) as any);
            this.skip();
          }
        },
      }) as AstNode;
      if (!spliced.loc && fallbackLoc) spliced.loc = fallbackLoc;
      out.push(replaced ? spliced : stampLocTree(spliced, fallbackLoc));
    }
  };

  const tmpl = useTemplateFeature
    ? hostTemplatesByRootKey.get(`${table.index}:${h.colName}`)
    : undefined;

  if (tmpl) {
    const inst = backend.emitInstantiateTemplate!(backendCtx, tmpl, "__h", "");
    pushBackendCode(inst.lines.join("\n"), createLoc, true);
    const clearWordMasks = new Map<string, number>();

    for (const ns of tmpl.nodes) {
      if (ns.slot < 0) continue;
      const nodeExpr = inst.slotExprs[ns.slot];
      for (const p of ns.runtimeProps) {
        const expr = mode === "mount" ? p.mountCode : p.sysCode;
        const propAst = mode === "mount" ? p.mountAst : p.sysAst;
        if (p.dynamicMeta) {
          const vName = `__v${p.dynamicMeta.propIdx}`;
          const valNode = propAst ? cloneAst(propAst) : stampLocTree(parseJsExpr(expr), p.loc);
          out.push(b.varDecl("const", vName, valNode, valNode.loc ?? p.loc));
          out.push(emitCommittedWriteAst(table, p.dynamicMeta, b.id(vName), p.loc));
          pushBackendCode(
            backend.emitSetProp(backendCtx, {
              hostExpr: nodeExpr,
              tag: ns.host.tag,
              propName: p.propName,
              valueExpr: vName,
              isEvent: p.isEvent,
              phase: "mount",
            }),
            p.loc,
          );
          clearWordMasks.set(
            p.dynamicMeta.dirtyColName,
            (clearWordMasks.get(p.dynamicMeta.dirtyColName) ?? 0) | p.dynamicMeta.bitMask,
          );
        } else if (propAst) {
          pushBackendSetPropAst(
            nodeExpr,
            ns.host.tag,
            p.propName,
            p.isEvent,
            expr,
            propAst,
            p.loc,
          );
        } else {
          pushBackendCode(
            backend.emitSetProp(backendCtx, {
              hostExpr: nodeExpr,
              tag: ns.host.tag,
              propName: p.propName,
              valueExpr: expr,
              isEvent: p.isEvent,
              phase: "mount",
            }),
            p.loc,
          );
        }
      }
      if (ns.needsCol) {
        out.push(
          b.exprStmt(
            b.assign(
              b.idx(b.memberChain(table.archVar, "cols", ns.host.colName), "__r"),
              parseJsExpr(nodeExpr),
            ),
          ),
        );
      }
    }

    for (const [dCol, mask] of clearWordMasks) {
      out.push(
        b.exprStmt(
          b.assign(
            b.idx(b.memberChain(table.archVar, "cols", dCol), "__r"),
            b.unary("~", b.lit(mask)),
            "&=",
          ),
        ),
      );
    }
    pushBackendCode(
      backend
        .emitInsertHost!(backendCtx, "__h", parentArg, beforeArg, "", batchVar)
        .join("\n"),
    );
    return out;
  }

  const useHmrReuse = ctx.hmr && mode === "mount" && Boolean(h.stableHostKey);
  if (useHmrReuse) {
    const hmrTag = h.tag ?? "host";
    let hmrParentExpr = parentArg;
    if (hmrParentExpr === undefined) {
      if (backend.name === "dom") {
        backendCtx.addImport("@levia/dom", "getDomRoot as _$root");
        hmrParentExpr = "_$root()";
      } else {
        hmrParentExpr = "null";
      }
    }
    const hmrBeforeExpr = beforeArg ?? "null";
    const createStmts = parseJsStmts(
      backend
        .emitCreateHost(backendCtx, {
          targetVar: "__hmrNew",
          tag: h.tag,
          parentExpr: parentArg,
          beforeExpr: beforeArg,
          indent: "",
          batchVar,
        })
        .join("\n"),
    );
    if (createLoc && createStmts.length > 0) {
      createStmts[0] = Object.assign(createStmts[0], {
        loc: { start: createLoc.start, end: createLoc.start },
      });
    }
    out.push(
      ...parseJsStmts(`
        let __h;
        let __hmrReused = false;
        let __hmrPrevHost = null;
        if (__hmrSnap) {
          const __hh = __hmrSnap[${JSON.stringify(table.stableKey)}]?.hosts?.[${JSON.stringify(h.stableHostKey)}];
          if (__hh && __hh.tag === ${JSON.stringify(hmrTag)} && __r < __hh.nodes.length && __hh.nodes[__r] && !__hh.claimed[__r]) {
            __h = __hh.nodes[__r];
            __hh.claimed[__r] = true;
            __hmrReused = true;
            __hmrPrevHost = __hh;
          }
        }
      `),
      b.ifStmt(
        b.id("__hmrReused"),
        parseJsStmts(
          `hmrPlaceReusedHost(__h, ${hmrParentExpr}, ${hmrBeforeExpr}, __hmrCursors);`,
        ),
        [
          ...createStmts,
          b.exprStmt(b.assign(b.id("__h"), b.id("__hmrNew"))),
          ...parseJsStmts(
            `if (__hmrSnap) hmrPlaceReusedHost(__h, ${hmrParentExpr}, ${hmrBeforeExpr}, __hmrCursors);`,
          ),
        ],
      ),
    );
  } else {
    pushBackendCode(
      backend
        .emitCreateHost(backendCtx, {
          targetVar: "__h",
          tag: h.tag,
          parentExpr: parentArg,
          beforeExpr: beforeArg,
          indent: "",
          batchVar,
        })
        .join("\n"),
      createLoc,
      true,
    );
  }
  const clearWordMasks = new Map<string, number>();
  const currentPropNames: string[] = [];
  const currentEventNames: string[] = [];
  for (const p of h.props) {
    const expr = mode === "mount" ? p.mountCode : p.sysCode;
    const propAst = mode === "mount" ? p.mountAst : p.sysAst;
    if (p.isEvent) {
      currentEventNames.push(p.propName);
    } else {
      currentPropNames.push(p.propName);
    }
    if (p.dynamicMeta) {
      const vName = `__v${p.dynamicMeta.propIdx}`;
      const valNode = propAst ? cloneAst(propAst) : stampLocTree(parseJsExpr(expr), p.loc);
      out.push(b.varDecl("const", vName, valNode, valNode.loc ?? p.loc));
      out.push(emitCommittedWriteAst(table, p.dynamicMeta, b.id(vName), p.loc));
      if (useHmrReuse) {
        const updateStmts = parseJsStmts(
          backend.emitSetProp(backendCtx, {
            hostExpr: "__h",
            tag: h.tag,
            propName: p.propName,
            valueExpr: vName,
            isEvent: p.isEvent,
            phase: "update",
          }),
        );
        const mountStmts = parseJsStmts(
          backend.emitSetProp(backendCtx, {
            hostExpr: "__h",
            tag: h.tag,
            propName: p.propName,
            valueExpr: vName,
            isEvent: p.isEvent,
            phase: "mount",
          }),
        );
        out.push(
          b.ifStmt(
            b.id("__hmrReused"),
            [
              b.ifStmt(
                parseJsExpr(
                  `!__hmrPrevHost.props || !(${JSON.stringify(p.propName)} in __hmrPrevHost.props) || __hmrPrevHost.props[${JSON.stringify(p.propName)}][__r] !== ${vName}`,
                ),
                updateStmts,
              ),
            ],
            mountStmts,
          ),
        );
      } else {
        pushBackendCode(
          backend.emitSetProp(backendCtx, {
            hostExpr: "__h",
            tag: h.tag,
            propName: p.propName,
            valueExpr: vName,
            isEvent: p.isEvent,
            phase: "mount",
          }),
          p.loc,
        );
      }
      clearWordMasks.set(
        p.dynamicMeta.dirtyColName,
        (clearWordMasks.get(p.dynamicMeta.dirtyColName) ?? 0) | p.dynamicMeta.bitMask,
      );
    } else if (propAst) {
      pushBackendSetPropAst("__h", h.tag, p.propName, p.isEvent, expr, propAst, p.loc);
    } else {
      pushBackendCode(
        backend.emitSetProp(backendCtx, {
          hostExpr: "__h",
          tag: h.tag,
          propName: p.propName,
          valueExpr: expr,
          isEvent: p.isEvent,
          phase: "mount",
        }),
        p.loc,
      );
    }
  }
  if (useHmrReuse) {
    const keepPropCond =
      currentPropNames.length > 0
        ? currentPropNames.map((k) => `__pk !== ${JSON.stringify(k)}`).join(" && ")
        : "true";
    const keepEventCond =
      currentEventNames.length > 0
        ? currentEventNames.map((k) => `__ek !== ${JSON.stringify(k)}`).join(" && ")
        : "true";
    out.push(
      ...parseJsStmts(`
        if (__hmrReused && __hmrPrevHost) {
          for (const __pk in __hmrPrevHost.props) {
            if (${keepPropCond}) hmrClearHostProp(__h, __pk);
          }
          for (let __ei = 0; __ei < __hmrPrevHost.events.length; __ei++) {
            const __ek = __hmrPrevHost.events[__ei];
            if (${keepEventCond}) hmrClearHostProp(__h, __ek);
          }
        }
      `),
    );
  }
  for (const [dCol, mask] of clearWordMasks) {
    out.push(
      b.exprStmt(
        b.assign(
          b.idx(b.memberChain(table.archVar, "cols", dCol), "__r"),
          b.unary("~", b.lit(mask)),
          "&=",
        ),
      ),
    );
  }
  out.push(
    b.exprStmt(
      b.assign(b.idx(b.memberChain(table.archVar, "cols", h.colName), "__r"), b.id("__h")),
    ),
  );
  return out;
}
