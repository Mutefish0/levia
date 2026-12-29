import { b, type AstNode } from "../ast-builder.js";
import type { ColBitInfo } from "../plan.js";
import type { EmitContext } from "./types.js";

export function emitStagingCommit(ctx: EmitContext): void {
  const {
    tables,
    tableColBits,
    tableMaskWordCounts,
    tableSubscribedMasks,
  } = ctx.optimized;
  const { emitter, tableHasRowSel, disposeNames } = ctx;

  // 2. Stage 1: registerStagingCommit (L1 Column Bitmap + M3 Sparse Column Jump Table + M4 L2 Row Selection)
  const SPARSE_STAGE_WORD_THRESHOLD = 8;

  function emitSingleColCommit(
    c: ColBitInfo,
    mode: "write" | "sync",
    useRowSel: boolean,
    wordIdx: number,
  ): AstNode[] {
    const out: AstNode[] = [];
    const curVar = `c_${c.colName}`;
    const nextVar = `c_${c.colName}__next`;
    const prevVar = `c_${c.colName}__prev`;

    const syncPrevStmt = () =>
      b.exprStmt(b.assign(b.idx(b.id(prevVar), "__r"), b.idx(b.id(curVar), "__r")));
    const copyNextStmt = () =>
      b.exprStmt(b.assign(b.idx(b.id(curVar), "__r"), b.idx(b.id(nextVar), "__r")));

    const emitSelOrFull = (
      selVar: string,
      idxVar: string,
      rowsVar: string,
      cntVar: string,
      perRowStmts: AstNode[],
    ): AstNode =>
      b.ifStmt(
        b.unary("!", b.memberChain(selVar, "all")),
        [
          b.varDecl("const", rowsVar, b.memberChain(selVar, "rows")),
          b.varDecl("const", cntVar, b.memberChain(selVar, "count")),
          b.forRange(idxVar, cntVar, [
            b.varDecl("const", "__r", b.idx(b.id(rowsVar), idxVar)),
            ...perRowStmts,
          ]),
        ],
        [b.forRange("__r", "count", perRowStmts)],
      );

    out.push(b.varDecl("const", curVar, b.memberChain("cols", c.colName)));
    if (mode === "write") {
      out.push(b.varDecl("const", nextVar, b.memberChain("cols", `${c.colName}__next`)));
      if (c.subscribed) {
        out.push(b.varDecl("const", prevVar, b.memberChain("cols", `${c.colName}__prev`)));
        if (useRowSel) {
          out.push(
            b.ifStmt(
              b.logical(
                "&&",
                b.binary(
                  "!==",
                  b.binary("&", b.id(`__sync${wordIdx}`), b.lit(c.bitMask)),
                  b.lit(0),
                ),
                b.unary("!", b.memberChain("__writeSel", "all")),
              ),
              [emitSelOrFull("__syncSel", "__si", "__sr", "__sc", [syncPrevStmt()])],
            ),
          );
          out.push(
            emitSelOrFull("__writeSel", "__wi", "__wr", "__wc", [
              syncPrevStmt(),
              copyNextStmt(),
            ]),
          );
        } else {
          out.push(b.forRange("__r", "count", [syncPrevStmt(), copyNextStmt()]));
        }
      } else {
        if (useRowSel) {
          out.push(emitSelOrFull("__writeSel", "__wi", "__wr", "__wc", [copyNextStmt()]));
        } else {
          out.push(b.forRange("__r", "count", [copyNextStmt()]));
        }
      }
    } else {
      out.push(b.varDecl("const", prevVar, b.memberChain("cols", `${c.colName}__prev`)));
      if (useRowSel) {
        out.push(emitSelOrFull("__syncSel", "__si", "__sr", "__sc", [syncPrevStmt()]));
      } else {
        out.push(b.forRange("__r", "count", [syncPrevStmt()]));
      }
    }
    return out;
  }

  for (const t of tables) {
    const wordCounts = tableMaskWordCounts.get(t.index)!;
    if (wordCounts.totalWords === 0) continue;
    const subMasks = tableSubscribedMasks.get(t.index)!;
    const colBits = tableColBits.get(t.index)!;
    const useRowSel = tableHasRowSel(t);
    const dName = `__dispose_stage_${t.index}`;
    disposeNames.push(dName);

    const body: AstNode[] = [];
    const anyParts: AstNode[] = [];

    for (let w = 0; w < wordCounts.totalWords; w++) {
      const hasBase = w < wordCounts.baseWords;
      const smVar = `__sm${w}`;
      const syncVar = `__sync${w}`;
      if (hasBase) {
        body.push(b.varDecl("const", smVar, b.id(`${t.name}_stagedColMask${w}`)));
        body.push(b.exprStmt(b.assign(b.id(`${t.name}_stagedColMask${w}`), b.lit(0))));
      } else {
        body.push(b.varDecl("const", smVar, b.lit(0)));
      }
      if (subMasks[w] !== 0) {
        body.push(
          b.varDecl(
            "const",
            syncVar,
            b.binary("&", b.id(`${t.name}_prevDeltaColMask${w}`), b.lit(subMasks[w])),
          ),
        );
      } else {
        body.push(b.varDecl("const", syncVar, b.lit(0)));
      }
      body.push(b.exprStmt(b.assign(b.id(`${t.name}_deltaColMask${w}`), b.id(smVar))));
      body.push(b.exprStmt(b.assign(b.id(`${t.name}_prevDeltaColMask${w}`), b.id(smVar))));
      anyParts.push(
        subMasks[w] !== 0 ? b.binary("|", b.id(smVar), b.id(syncVar)) : b.id(smVar),
      );
    }

    const anyZero = b.binary("===", b.foldBinary("|", anyParts), b.lit(0));
    if (useRowSel) {
      body.push(
        b.ifStmt(anyZero, [
          b.ifStmt(
            b.logical(
              "||",
              b.memberChain(`${t.name}_deltaSel`, "all"),
              b.binary("!==", b.memberChain(`${t.name}_deltaSel`, "count"), b.lit(0)),
            ),
            b.exprStmt(b.call(b.memberChain(`${t.name}_deltaSel`, "clear"))),
          ),
          b.ret(),
        ]),
      );
      body.push(b.varDecl("const", "count", b.memberChain(t.archVar, "count")));
      body.push(
        b.ifStmt(b.binary("===", b.id("count"), b.lit(0)), [
          b.exprStmt(b.call(b.memberChain(`${t.name}_stagedSel`, "clear"))),
          b.exprStmt(b.call(b.memberChain(`${t.name}_deltaSel`, "clear"))),
          b.ret(),
        ]),
      );
      body.push(b.varDecl("const", "__syncSel", b.id(`${t.name}_deltaSel`)));
      body.push(b.varDecl("const", "__writeSel", b.id(`${t.name}_stagedSel`)));
    } else {
      body.push(b.ifStmt(anyZero, b.ret()));
      body.push(b.varDecl("const", "count", b.memberChain(t.archVar, "count")));
      body.push(b.ifStmt(b.binary("===", b.id("count"), b.lit(0)), b.ret()));
    }
    body.push(b.varDecl("const", "cols", b.memberChain(t.archVar, "cols")));

    for (let w = 0; w < wordCounts.totalWords; w++) {
      const colsInWord = [...colBits.values()].filter(
        (c) => c.wordIdx === w && (!c.isView || c.subscribed),
      );
      if (colsInWord.length === 0) continue;

      if (colsInWord.length >= SPARSE_STAGE_WORD_THRESHOLD) {
        const wordInit: AstNode =
          w < wordCounts.baseWords
            ? subMasks[w] !== 0
              ? b.binary("|", b.id(`__sm${w}`), b.id(`__sync${w}`))
              : b.id(`__sm${w}`)
            : b.id(`__sync${w}`);
        const cases: AstNode[] = colsInWord.map((c) => {
          const bitPos = 31 - Math.clz32(c.bitMask);
          let caseStmts: AstNode[];
          if (!c.isView && c.subscribed) {
            caseStmts = [
              b.ifStmt(
                b.binary("!==", b.binary("&", b.id(`__sm${w}`), b.lit(c.bitMask)), b.lit(0)),
                emitSingleColCommit(c, "write", useRowSel, w),
                emitSingleColCommit(c, "sync", useRowSel, w),
              ),
            ];
          } else if (!c.isView) {
            caseStmts = emitSingleColCommit(c, "write", useRowSel, w);
          } else {
            caseStmts = emitSingleColCommit(c, "sync", useRowSel, w);
          }
          return b.switchCase(b.lit(bitPos), [b.block([...caseStmts, b.brk()])]);
        });
        body.push(
          b.block([
            b.varDecl("let", "__w", wordInit),
            b.whileLoop(b.binary("!==", b.id("__w"), b.lit(0)), [
              b.varDecl("const", "__bit", b.binary("&", b.id("__w"), b.unary("-", b.id("__w")))),
              b.exprStmt(b.assign(b.id("__w"), b.id("__bit"), "^=")),
              b.switchStmt(
                b.binary("-", b.lit(31), b.call(b.memberChain("Math", "clz32"), [b.id("__bit")])),
                cases,
              ),
            ]),
          ]),
        );
      } else {
        const wordStmts: AstNode[] = [];
        for (const c of colsInWord) {
          if (!c.isView) {
            const alt = c.subscribed
              ? b.ifStmt(
                  b.binary("!==", b.binary("&", b.id(`__sync${w}`), b.lit(c.bitMask)), b.lit(0)),
                  emitSingleColCommit(c, "sync", useRowSel, w),
                )
              : null;
            wordStmts.push(
              b.ifStmt(
                b.binary("!==", b.binary("&", b.id(`__sm${w}`), b.lit(c.bitMask)), b.lit(0)),
                emitSingleColCommit(c, "write", useRowSel, w),
                alt,
              ),
            );
          } else if (c.subscribed) {
            wordStmts.push(
              b.ifStmt(
                b.binary("!==", b.binary("&", b.id(`__sync${w}`), b.lit(c.bitMask)), b.lit(0)),
                emitSingleColCommit(c, "sync", useRowSel, w),
              ),
            );
          }
        }
        if (wordCounts.totalWords > 1) {
          body.push(
            b.ifStmt(
              b.binary("!==", b.binary("|", b.id(`__sm${w}`), b.id(`__sync${w}`)), b.lit(0)),
              wordStmts,
            ),
          );
        } else {
          body.push(...wordStmts);
        }
      }
    }

    if (useRowSel) {
      body.push(
        b.exprStmt(b.call(b.memberChain("__syncSel", "clear"))),
        b.exprStmt(b.assign(b.id(`${t.name}_deltaSel`), b.id("__writeSel"))),
        b.exprStmt(b.assign(b.id(`${t.name}_stagedSel`), b.id("__syncSel"))),
      );
    }

    emitter.stmt(
      b.varDecl("const", dName, b.call("registerStagingCommit", [b.arrow([], body)])),
    );
  }
}
