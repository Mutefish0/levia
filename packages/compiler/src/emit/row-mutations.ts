import { b, parseJsExpr, type AstNode } from "../ast-builder.js";
import { coerceExpr } from "../plan.js";
import type { EmitContext } from "./types.js";
import { emitAncestorIdCopiesAst } from "./helpers.js";

export function emitRowMutations(ctx: EmitContext): void {
  const { tables, tableDirtyWords } = ctx.optimized;
  const { emitter, disposeNames } = ctx;

  // 3. Stage 2: registerRowMutations (INSERT / DELETE / TRUNCATE) via ESTree AST
  const loopTables = tables.filter((t) => t.isLoop);
  if (loopTables.length === 0) return;

  const dName = `__dispose_mutations`;
  disposeNames.push(dName);

  const fnBody: AstNode[] = [];

  for (const lt of loopTables) {
    const ownerTable = tables[lt.listOwnerTableIdx!];
    const prBody: AstNode[] = [
      b.varDecl("const", "__pid", b.idx(b.memberChain(ownerTable.archVar, "rowToId"), "__pr")),
      b.varDecl(
        "const",
        "__pState",
        b.idx(b.memberChain(ownerTable.archVar, "cols", "__state"), "__pr"),
      ),
      b.varDecl(
        "const",
        "__lst",
        b.idx(b.memberChain(ownerTable.archVar, "cols", lt.listColName!), "__pr"),
      ),
      b.ifStmt(b.unary("!", b.id("__lst")), b.cont()),
      b.ifStmt(b.binary("===", b.id("__pState"), b.lit(3)), [
        b.forRange("__cr", b.memberChain(lt.archVar, "count"), [
          b.ifStmt(
            b.binary(
              "===",
              b.idx(b.memberChain(lt.archVar, "cols", "__parentId"), "__cr"),
              b.id("__pid"),
            ),
            [
              b.exprStmt(
                b.assign(b.idx(b.memberChain(lt.archVar, "cols", "__state"), "__cr"), b.lit(3)),
              ),
              b.exprStmt(b.assign(b.id(`${lt.name}_hasLifecycle`), b.lit(true))),
            ],
          ),
        ]),
        b.cont(),
      ]),
      b.varDecl("const", "__batch", b.call(b.memberChain("__lst", "applyCommands"))),
      // Removals
      b.forRange("__i", b.memberChain("__batch", "removed", "length"), [
        b.varDecl(
          "const",
          "__eid",
          b.call(b.memberChain(`${lt.name}_itemToEntity`, "get"), [
            b.idx(b.memberChain("__batch", "removed"), "__i"),
          ]),
        ),
        b.ifStmt(
          b.logical(
            "&&",
            b.binary("!==", b.id("__eid"), b.id("undefined")),
            b.binary("!==", b.idx(b.memberChain(lt.archVar, "alive"), "__eid"), b.lit(0)),
          ),
          [
            b.exprStmt(
              b.assign(
                b.idx(
                  b.memberChain(lt.archVar, "cols", "__state"),
                  b.idx(b.memberChain(lt.archVar, "idToRow"), "__eid"),
                ),
                b.lit(3),
              ),
            ),
            b.exprStmt(b.assign(b.id(`${lt.name}_hasLifecycle`), b.lit(true))),
          ],
        ),
      ]),
    ];

    if (lt.hasListIndex) {
      prBody.push(
        b.varDecl(
          "const",
          "__baseIdx",
          b.binary(
            "-",
            b.memberChain("__batch", "order", "length"),
            b.memberChain("__batch", "added", "length"),
          ),
        ),
      );
    }

    prBody.push(
      b.ifStmt(
        b.binary(">", b.memberChain("__batch", "added", "length"), b.lit(0)),
        b.exprStmt(
          b.call(b.memberChain(lt.archVar, "reserve"), [
            b.binary(
              "+",
              b.memberChain(lt.archVar, "count"),
              b.memberChain("__batch", "added", "length"),
            ),
          ]),
        ),
      ),
    );

    // Additions
    const addBody: AstNode[] = [
      b.varDecl("const", "__item", b.idx(b.memberChain("__batch", "added"), "__i")),
      b.varDecl("const", "__eid", b.call(b.memberChain(lt.archVar, "alloc"))),
      b.varDecl("const", "__cr", b.idx(b.memberChain(lt.archVar, "idToRow"), "__eid")),
      b.exprStmt(
        b.call(b.memberChain(`${lt.name}_itemToEntity`, "set"), [
          b.memberChain("__item", "id"),
          b.id("__eid"),
        ]),
      ),
      b.exprStmt(
        b.assign(b.idx(b.memberChain(lt.archVar, "cols", "__parentId"), "__cr"), b.id("__pid")),
      ),
      ...emitAncestorIdCopiesAst(lt, ownerTable, "__cr", "__pr"),
      b.exprStmt(
        b.assign(
          b.idx(b.memberChain(lt.archVar, "cols", "__listItemId"), "__cr"),
          b.memberChain("__item", "id"),
        ),
      ),
    ];
    if (lt.hasListIndex) {
      addBody.push(
        b.exprStmt(
          b.assign(
            b.idx(b.memberChain(lt.archVar, "cols", "__listIndex"), "__cr"),
            b.binary("+", b.id("__baseIdx"), b.id("__i")),
          ),
        ),
      );
    }
    for (const f of lt.itemFields ?? []) {
      addBody.push(
        b.exprStmt(
          b.assign(
            b.idx(b.memberChain(lt.archVar, "cols", `__item_${f.name}`), "__cr"),
            parseJsExpr(coerceExpr(f.type, `__item.${f.name}`)),
          ),
        ),
      );
    }
    const ltDirtyWords = tableDirtyWords.get(lt.index) ?? 0;
    for (let w = 0; w < ltDirtyWords; w++) {
      addBody.push(
        b.exprStmt(
          b.assign(b.idx(b.memberChain(lt.archVar, "cols", `__hostDirty${w}`), "__cr"), b.lit(0)),
        ),
      );
    }
    addBody.push(
      b.exprStmt(b.assign(b.idx(b.memberChain(lt.archVar, "cols", "__state"), "__cr"), b.lit(1))),
      b.exprStmt(b.assign(b.id(`${lt.name}_hasLifecycle`), b.lit(true))),
    );
    prBody.push(b.forRange("__i", b.memberChain("__batch", "added", "length"), addBody));

    const alivePairGuard = () =>
      b.foldLogical("&&", [
        b.binary("!==", b.id("__eidA"), b.id("undefined")),
        b.binary("!==", b.id("__eidB"), b.id("undefined")),
        b.binary("!==", b.idx(b.memberChain(lt.archVar, "alive"), "__eidA"), b.lit(0)),
        b.binary("!==", b.idx(b.memberChain(lt.archVar, "alive"), "__eidB"), b.lit(0)),
      ]);

    if (lt.hasListIndex) {
      prBody.push(
        b.ifStmt(
          b.logical(
            "&&",
            b.binary(">", b.memberChain("__batch", "removed", "length"), b.lit(0)),
            b.binary(">", b.memberChain("__batch", "order", "length"), b.lit(0)),
          ),
          [
            b.forRange("__i", b.memberChain("__batch", "order", "length"), [
              b.varDecl(
                "const",
                "__eid",
                b.call(b.memberChain(`${lt.name}_itemToEntity`, "get"), [
                  b.idx(b.memberChain("__batch", "order"), "__i"),
                ]),
              ),
              b.ifStmt(
                b.logical(
                  "&&",
                  b.binary("!==", b.id("__eid"), b.id("undefined")),
                  b.binary("!==", b.idx(b.memberChain(lt.archVar, "alive"), "__eid"), b.lit(0)),
                ),
                [
                  b.exprStmt(
                    b.assign(
                      b.idx(
                        b.memberChain(lt.archVar, "cols", "__listIndex"),
                        b.idx(b.memberChain(lt.archVar, "idToRow"), "__eid"),
                      ),
                      b.id("__i"),
                    ),
                  ),
                ],
              ),
            ]),
          ],
          b.ifStmt(
            b.logical(
              "&&",
              b.memberChain("__batch", "swapped"),
              b.binary(">", b.memberChain("__batch", "swapped", "length"), b.lit(0)),
            ),
            [
              b.forRange("__i", b.memberChain("__batch", "swapped", "length"), [
                b.varDecl("const", "__pair", b.idx(b.memberChain("__batch", "swapped"), "__i")),
                b.varDecl(
                  "const",
                  "__eidA",
                  b.call(b.memberChain(`${lt.name}_itemToEntity`, "get"), [
                    b.idx(b.id("__pair"), 0),
                  ]),
                ),
                b.varDecl(
                  "const",
                  "__eidB",
                  b.call(b.memberChain(`${lt.name}_itemToEntity`, "get"), [
                    b.idx(b.id("__pair"), 1),
                  ]),
                ),
                b.ifStmt(alivePairGuard(), [
                  b.varDecl(
                    "const",
                    "__rA",
                    b.idx(b.memberChain(lt.archVar, "idToRow"), "__eidA"),
                  ),
                  b.varDecl(
                    "const",
                    "__rB",
                    b.idx(b.memberChain(lt.archVar, "idToRow"), "__eidB"),
                  ),
                  b.varDecl(
                    "const",
                    "__tmpIdx",
                    b.idx(b.memberChain(lt.archVar, "cols", "__listIndex"), "__rA"),
                  ),
                  b.exprStmt(
                    b.assign(
                      b.idx(b.memberChain(lt.archVar, "cols", "__listIndex"), "__rA"),
                      b.idx(b.memberChain(lt.archVar, "cols", "__listIndex"), "__rB"),
                    ),
                  ),
                  b.exprStmt(
                    b.assign(
                      b.idx(b.memberChain(lt.archVar, "cols", "__listIndex"), "__rB"),
                      b.id("__tmpIdx"),
                    ),
                  ),
                ]),
              ]),
            ],
          ),
        ),
      );
    }

    if (lt.hosts.some((h) => !h.parentHostCol)) {
      prBody.push(
        b.ifStmt(b.memberChain("__batch", "swapped"), [
          b.forRange("__i", b.memberChain("__batch", "swapped", "length"), [
            b.varDecl("const", "__pair", b.idx(b.memberChain("__batch", "swapped"), "__i")),
            b.varDecl(
              "const",
              "__eidA",
              b.call(b.memberChain(`${lt.name}_itemToEntity`, "get"), [b.idx(b.id("__pair"), 0)]),
            ),
            b.varDecl(
              "const",
              "__eidB",
              b.call(b.memberChain(`${lt.name}_itemToEntity`, "get"), [b.idx(b.id("__pair"), 1)]),
            ),
            b.ifStmt(alivePairGuard(), [
              b.exprStmt(
                b.call(b.memberChain(`${lt.name}_pendingSwaps`, "push"), [
                  b.id("__eidA"),
                  b.id("__eidB"),
                ]),
              ),
              b.exprStmt(b.assign(b.id(`${lt.name}_hasLifecycle`), b.lit(true))),
            ]),
          ]),
        ]),
      );
    }

    fnBody.push(b.forRange("__pr", b.memberChain(ownerTable.archVar, "count"), prBody));
  }

  emitter.stmt(
    b.varDecl("const", dName, b.call("registerRowMutations", [b.arrow([], fnBody)])),
  );
}
