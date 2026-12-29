import {
  b,
  parseJsExpr,
  type AstNode,
} from "../ast-builder.js";
import {
  branchGenCol,
  coerceExpr,
  ensureAncestorIdCol,
  formatColRead,
  type TableSpec,
} from "../plan.js";
import type { EmitContext } from "./types.js";

export function emitTablesAndWriters(ctx: EmitContext): void {
  const {
    tables,
    segments,
    tableDirtyWords,
    segHasDynamicHostProps,
    tableHasGuardedHosts,
    segHasGuardedResources,
    tableMaskWordCounts,
  } = ctx.optimized;
  const { emitter, tableHasRowSel } = ctx;
  const { hostHasTableCol } = ctx.templatePlan;

  // Pre-scan loop hosts that climb >= 2 levels for parentHostCol / anchorHostCol
  for (const t of tables) {
    if (!t.isLoop) continue;
    for (const h of t.hosts) {
      if (h.parentHostCol) continue;
      let cur: TableSpec = t;
      let depth = 0;
      while (cur.isLoop && cur.parentTableIdx !== undefined) {
        depth++;
        const pTable = tables[cur.parentTableIdx];
        if (cur.parentHostCol) {
          if (depth >= 2) ensureAncestorIdCol(tables, t.index, pTable.index);
          break;
        }
        cur = pTable;
      }
      cur = t;
      depth = 0;
      while (cur.isLoop && cur.parentTableIdx !== undefined) {
        depth++;
        const pTable = tables[cur.parentTableIdx];
        if (cur.anchorHostCol) {
          if (depth >= 2) ensureAncestorIdCol(tables, t.index, pTable.index);
          break;
        }
        if (cur.parentHostCol) break;
        cur = pTable;
      }
    }
  }

  // 1. Emit Columnar Tables, L1 Column Bitmasks & External Staging Writers via ESTree AST
  for (const t of tables) {
    const schemaEntries: Array<[string, AstNode]> = [["__state", b.lit("u8")]];
    if (t.isLoop) {
      schemaEntries.push(["__parentId", b.lit("u32")]);
      for (const ancIdx of [...t.ancestorIdCols].sort((a, c) => a - c)) {
        schemaEntries.push([`__ancId_${ancIdx}`, b.lit("u32")]);
      }
      schemaEntries.push(["__listItemId", b.lit("u32")]);
      if (t.hasListIndex) {
        schemaEntries.push(["__listIndex", b.lit("u32")]);
      }
      for (const f of t.itemFields ?? []) {
        schemaEntries.push([`__item_${f.name}`, b.lit(f.type)]);
      }
    }
    for (const { colName, type } of t.atomics.values()) {
      schemaEntries.push([colName, b.lit(type)]);
      schemaEntries.push([`${colName}__next`, b.lit(type)]);
      if (t.subscribed.has(colName)) {
        schemaEntries.push([`${colName}__prev`, b.lit(type)]);
      }
    }
    for (const { colName, type } of t.memos.values()) {
      schemaEntries.push([colName, b.lit(type)]);
      if (t.subscribed.has(colName)) {
        schemaEntries.push([`${colName}__prev`, b.lit(type)]);
      }
    }
    for (const { colName } of t.lists.values()) {
      schemaEntries.push([colName, b.lit("ref")]);
    }
    for (const br of t.branches) {
      schemaEntries.push([br.id, b.lit("u8")]);
      schemaEntries.push([`${br.id}__prev`, b.lit("u8")]);
      schemaEntries.push([branchGenCol(br.id, 1), b.lit("u32")]);
      if (br.hasAlternate) {
        schemaEntries.push([branchGenCol(br.id, 2), b.lit("u32")]);
      }
    }
    for (const h of t.hosts) {
      if (hostHasTableCol(t.index, h.colName)) {
        schemaEntries.push([h.colName, b.lit("ref")]);
      }
      for (const p of h.props) {
        if (p.dynamicMeta) {
          schemaEntries.push([
            p.dynamicMeta.committedColName,
            b.lit(p.dynamicMeta.committedColType),
          ]);
        }
      }
    }
    const dirtyWordCount = tableDirtyWords.get(t.index) ?? 0;
    for (let w = 0; w < dirtyWordCount; w++) {
      const bitCount =
        w < dirtyWordCount - 1
          ? 30
          : t.hosts.reduce(
              (acc, h) => acc + h.props.filter((p) => Boolean(p.dynamicMeta)).length,
              0,
            ) -
            w * 30;
      const dirtyColType = bitCount <= 8 ? "u8" : "u32";
      schemaEntries.push([`__hostDirty${w}`, b.lit(dirtyColType)]);
    }
    for (const r of t.resources) {
      schemaEntries.push([r.colName, b.lit("ref")]);
    }
    const resWordCount = Math.ceil(t.resources.length / 30);
    for (let w = 0; w < resWordCount; w++) {
      schemaEntries.push([`__resAlive${w}`, b.lit("u32")]);
    }
    for (const sCol of t.staticCols) {
      schemaEntries.push([sCol, b.lit("ref")]);
    }

    emitter.stmt(
      b.exportDecl(
        b.varDecl("const", t.archVar, b.call("createTable", [b.obj(schemaEntries)])),
      ),
    );
    emitter.stmt(b.varDecl("let", `${t.name}_hasLifecycle`, b.lit(false)));

    const wordCounts = tableMaskWordCounts.get(t.index)!;
    for (let w = 0; w < wordCounts.baseWords; w++) {
      emitter.stmt(b.varDecl("let", `${t.name}_stagedColMask${w}`, b.lit(0)));
    }
    for (let w = 0; w < wordCounts.totalWords; w++) {
      emitter.stmt(b.varDecl("let", `${t.name}_deltaColMask${w}`, b.lit(0)));
      emitter.stmt(b.varDecl("let", `${t.name}_prevDeltaColMask${w}`, b.lit(0)));
    }
    if (tableHasRowSel(t)) {
      emitter.stmt(b.varDecl("let", `${t.name}_stagedSel`, b.call("createRowSelection")));
      emitter.stmt(b.varDecl("let", `${t.name}_deltaSel`, b.call("createRowSelection")));
    }
    if (tableHasGuardedHosts.get(t.index)) {
      emitter.stmt(b.varDecl("const", `${t.name}_pendingRemoveHosts`, b.arr([])));
    }
    for (const segIdx of t.segmentIndices) {
      if (segHasDynamicHostProps.get(segIdx)) {
        emitter.stmt(b.varDecl("let", `${segments[segIdx].name}_hasHostDirty`, b.lit(false)));
        if (t.isLoop) {
          emitter.stmt(
            b.varDecl("const", `${segments[segIdx].name}_sinkSel`, b.call("createRowSelection")),
          );
        }
      }
      if (segHasGuardedResources.get(segIdx)) {
        emitter.stmt(
          b.varDecl("const", `${segments[segIdx].name}_pendingResources`, b.arr([])),
        );
      }
    }
    if (t.isLoop) {
      emitter.stmt(b.varDecl("const", `${t.name}_itemToEntity`, b.newExpr("Map")));
      if (t.hosts.some((h) => !h.parentHostCol)) {
        emitter.stmt(b.varDecl("const", `${t.name}_pendingSwaps`, b.arr([])));
      }
    }

    const useRowSelOnWrite = tableHasRowSel(t);
    const aliveGuard = () =>
      b.ifStmt(
        b.logical(
          "||",
          b.binary("===", b.idx(b.memberChain(t.archVar, "alive"), "id"), b.lit(0)),
          b.binary("!==", b.idx(b.memberChain(t.archVar, "gen"), "id"), b.id("myGen")),
        ),
        b.ret(),
      );
    const rowDecl = () =>
      b.varDecl("const", "row", b.idx(b.memberChain(t.archVar, "idToRow"), "id"));

    for (const { colName, type, wordIdx, bitMask, loc } of t.atomics.values()) {
      const setBody: AstNode[] = [
        aliveGuard(),
        rowDecl(),
        b.exprStmt(
          b.assign(
            b.idx(b.memberChain(t.archVar, "cols", `${colName}__next`), "row"),
            parseJsExpr(coerceExpr(type, "rawVal")),
          ),
          loc,
        ),
        b.exprStmt(b.assign(b.id(`${t.name}_stagedColMask${wordIdx}`), b.lit(bitMask), "|=")),
      ];
      if (useRowSelOnWrite) {
        setBody.push(
          b.exprStmt(
            b.call(b.memberChain(`${t.name}_stagedSel`, "mark"), [
              b.id("row"),
              b.memberChain(t.archVar, "count"),
            ]),
          ),
        );
      }
      setBody.push(b.exprStmt(b.call("scheduleFlush")));
      const setFn = b.fnDecl(`${t.name}_set_${colName}`, ["id", "myGen", "rawVal"], setBody);
      if (loc) setFn.loc = loc;
      emitter.stmt(b.exportDecl(setFn));

      const prevRead = formatColRead(`${t.archVar}.cols.${colName}__next[row]`, type);
      const updBody: AstNode[] = [
        aliveGuard(),
        rowDecl(),
        b.exprStmt(
          b.assign(
            b.idx(b.memberChain(t.archVar, "cols", `${colName}__next`), "row"),
            parseJsExpr(coerceExpr(type, `fn(${prevRead})`)),
          ),
          loc,
        ),
        b.exprStmt(b.assign(b.id(`${t.name}_stagedColMask${wordIdx}`), b.lit(bitMask), "|=")),
      ];
      if (useRowSelOnWrite) {
        updBody.push(
          b.exprStmt(
            b.call(b.memberChain(`${t.name}_stagedSel`, "mark"), [
              b.id("row"),
              b.memberChain(t.archVar, "count"),
            ]),
          ),
        );
      }
      updBody.push(b.exprStmt(b.call("scheduleFlush")));
      const updFn = b.fnDecl(`${t.name}_update_${colName}`, ["id", "myGen", "fn"], updBody);
      if (loc) updFn.loc = loc;
      emitter.stmt(b.exportDecl(updFn));
    }

    for (const rec of t.records.values()) {
      if (t.escapedRecords.has(rec.recColName)) {
        const readBody: AstNode[] = [
          b.varDecl(
            "const",
            "_p",
            b.idx(b.memberChain(t.archVar, "cols", `__rec_${rec.recColName}`), "row"),
          ),
          ...rec.fields.map((f) =>
            b.exprStmt(
              b.assign(
                b.memberChain("_p", f.fieldName),
                parseJsExpr(formatColRead(`${t.archVar}.cols.${f.colName}[row]`, f.type)),
              ),
            ),
          ),
          b.ret(b.id("_p")),
        ];
        const readFn = b.fnDecl(`${t.name}_read_${rec.recColName}`, ["row"], readBody);
        if (rec.loc) readFn.loc = rec.loc;
        emitter.stmt(readFn);
      }

      if (rec.isMemo) continue;

      const wordMasks = new Map<number, number>();
      for (const f of rec.fields) {
        const aMeta = t.atomics.get(f.colName)!;
        wordMasks.set(aMeta.wordIdx, (wordMasks.get(aMeta.wordIdx) ?? 0) | aMeta.bitMask);
      }
      const markStmts = (): AstNode[] => {
        const out: AstNode[] = [];
        for (const [wIdx, mask] of wordMasks) {
          out.push(b.exprStmt(b.assign(b.id(`${t.name}_stagedColMask${wIdx}`), b.lit(mask), "|=")));
        }
        if (useRowSelOnWrite) {
          out.push(
            b.exprStmt(
              b.call(b.memberChain(`${t.name}_stagedSel`, "mark"), [
                b.id("row"),
                b.memberChain(t.archVar, "count"),
              ]),
            ),
          );
        }
        out.push(b.exprStmt(b.call("scheduleFlush")));
        return out;
      };

      // _set_rec_
      const setRecFn = b.fnDecl(
        `${t.name}_set_rec_${rec.recColName}`,
        ["id", "myGen", "rawObj"],
        [
          aliveGuard(),
          rowDecl(),
          ...rec.fields.map((f) =>
            b.exprStmt(
              b.assign(
                b.idx(b.memberChain(t.archVar, "cols", `${f.colName}__next`), "row"),
                parseJsExpr(coerceExpr(f.type, `rawObj.${f.fieldName}`)),
              ),
              rec.loc,
            ),
          ),
          ...markStmts(),
        ],
      );
      if (rec.loc) setRecFn.loc = rec.loc;
      emitter.stmt(b.exportDecl(setRecFn));

      // _set_rec_args_
      const argNames = rec.fields.map((_, i) => `__v${i}`);
      const setRecArgsFn = b.fnDecl(
        `${t.name}_set_rec_args_${rec.recColName}`,
        ["id", "myGen", ...argNames],
        [
          aliveGuard(),
          rowDecl(),
          ...rec.fields.map((f, i) =>
            b.exprStmt(
              b.assign(
                b.idx(b.memberChain(t.archVar, "cols", `${f.colName}__next`), "row"),
                parseJsExpr(coerceExpr(f.type, argNames[i])),
              ),
              rec.loc,
            ),
          ),
          ...markStmts(),
        ],
      );
      if (rec.loc) setRecArgsFn.loc = rec.loc;
      emitter.stmt(b.exportDecl(setRecArgsFn));

      // _update_rec_
      const stagedObj = b.obj(
        rec.fields.map((f) => [
          f.fieldName,
          parseJsExpr(formatColRead(`${t.archVar}.cols.${f.colName}__next[row]`, f.type)),
        ]),
      );
      const updRecFn = b.fnDecl(
        `${t.name}_update_rec_${rec.recColName}`,
        ["id", "myGen", "fn"],
        [
          aliveGuard(),
          rowDecl(),
          b.varDecl("const", "_next", b.call("fn", [stagedObj])),
          ...rec.fields.map((f) =>
            b.exprStmt(
              b.assign(
                b.idx(b.memberChain(t.archVar, "cols", `${f.colName}__next`), "row"),
                parseJsExpr(coerceExpr(f.type, `_next.${f.fieldName}`)),
              ),
              rec.loc,
            ),
          ),
          ...markStmts(),
        ],
      );
      if (rec.loc) updRecFn.loc = rec.loc;
      emitter.stmt(b.exportDecl(updRecFn));
    }
  }
}
