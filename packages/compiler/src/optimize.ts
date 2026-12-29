import type { AtomicType } from "levia-js";
import { walk } from "estree-walker";
import { b, parseJsStmts, printExpr } from "./ast-builder.js";
import {
  collectDepMasks,
  formatColRead,
  makeRowAccessExpr,
  type ColBitInfo,
  type ColumnRef,
  type DepMaskEntry,
  type FlattenedProgram,
  type OptimizedProgram,
  type SteadyGroup,
  type SteadyStep,
  type SystemSegment,
  type TableSpec,
} from "./plan.js";

// ============================================================================
// Phase B.5 & B.6: Dirty Host Bits, Committed Columns & L1 Column Bitmasks
// ============================================================================

export function optimizeProgram(flattened: FlattenedProgram): OptimizedProgram {
  const { tables, segments } = flattened;

  // Phase B.5: Assign Dynamic Host Prop Dirty Bits & Committed Columns
  const tableDirtyWords = new Map<number, number>();
  const tableDirtyWordPropCount = new Map<string, number>();
  const tableDirtyWordHostCount = new Map<string, Set<string>>();
  const segHasDynamicHostProps = new Map<number, boolean>();
  const tableHasGuardedHosts = new Map<number, boolean>();
  const segHasGuardedResources = new Map<number, boolean>();

  for (const t of tables) {
    let propIdx = 0;
    let hasGuardedHost = false;
    for (const h of t.hosts) {
      if (h.guard) hasGuardedHost = true;
      for (const p of h.props) {
        if (p.isEvent || p.deps.length === 0) continue;
        const wordIdx = Math.floor(propIdx / 30);
        const bitMask = 1 << (propIdx % 30);
        const dColName = `__hostDirty${wordIdx}`;
        const wordKey = `${t.index}:${dColName}`;
        tableDirtyWordPropCount.set(
          wordKey,
          (tableDirtyWordPropCount.get(wordKey) ?? 0) + 1,
        );
        const hostSet = tableDirtyWordHostCount.get(wordKey) ?? new Set<string>();
        hostSet.add(h.colName);
        tableDirtyWordHostCount.set(wordKey, hostSet);

        // If directly reading a single scalar column, use typed committed storage (0 boxing)
        let committedColType: AtomicType | "ref" = "ref";
        if (p.deps.length === 1) {
          const d = p.deps[0];
          const directAcc = makeRowAccessExpr(
            tables,
            d.tableIdx,
            t.index,
            d.colName,
            "__r",
            "__id",
            false,
          );
          const formatted = formatColRead(directAcc, d.type);
          if (p.sysCode.trim() === formatted) {
            committedColType = d.type;
          }
        }
        p.dynamicMeta = {
          hostColName: h.colName,
          propName: p.propName,
          propIdx,
          wordIdx,
          dirtyColName: dColName,
          bitMask,
          committedColName: `${h.colName}__c${propIdx}`,
          committedColType,
          isBoolCommitted: committedColType === "bool",
        };
        propIdx++;
      }
    }
    tableDirtyWords.set(t.index, propIdx > 0 ? Math.ceil(propIdx / 30) : 0);
    tableHasGuardedHosts.set(t.index, hasGuardedHost);
  }

  for (const seg of segments) {
    const hasDyn = seg.hosts.some((h) =>
      h.props.some((p) => Boolean(p.dynamicMeta)),
    );
    segHasDynamicHostProps.set(seg.index, hasDyn);
    const hasGuardedResource = seg.resources.some((r) => Boolean(r.guard));
    segHasGuardedResources.set(seg.index, hasGuardedResource);
  }

  // Phase B.6: Assign L1 Modified Column Bitmap Indices (30-bit V8 Smi words)
  const tableColBits = new Map<number, Map<string, ColBitInfo>>();
  const tableMaskWordCounts = new Map<
    number,
    { totalWords: number; baseWords: number }
  >();
  const tableSubscribedMasks = new Map<number, number[]>();

  for (const t of tables) {
    const colMap = new Map<string, ColBitInfo>();
    let idx = 0;
    for (const a of t.atomics.values()) {
      colMap.set(a.colName, {
        colName: a.colName,
        type: a.type,
        wordIdx: a.wordIdx,
        bitMask: a.bitMask,
        isView: false,
        subscribed: t.subscribed.has(a.colName),
      });
      idx++;
    }
    const baseWords = idx > 0 ? Math.ceil(idx / 30) : 0;
    for (const m of t.memos.values()) {
      if (!t.subscribed.has(m.colName)) continue;
      const wordIdx = Math.floor(idx / 30);
      const bitMask = 1 << (idx % 30);
      colMap.set(m.colName, {
        colName: m.colName,
        type: m.type,
        wordIdx,
        bitMask,
        isView: true,
        subscribed: true,
      });
      idx++;
    }
    const totalWords = idx > 0 ? Math.ceil(idx / 30) : 0;
    const subMasks = new Array<number>(totalWords).fill(0);
    for (const info of colMap.values()) {
      if (info.subscribed) {
        subMasks[info.wordIdx] |= info.bitMask;
      }
    }
    tableColBits.set(t.index, colMap);
    tableMaskWordCounts.set(t.index, { totalWords, baseWords });
    tableSubscribedMasks.set(t.index, subMasks);
  }

  return {
    ...flattened,
    tableDirtyWords,
    tableDirtyWordPropCount,
    tableDirtyWordHostCount,
    segHasDynamicHostProps,
    tableHasGuardedHosts,
    segHasGuardedResources,
    tableColBits,
    tableMaskWordCounts,
    tableSubscribedMasks,
  };
}

// ============================================================================
// M2 Optimization Passes: Branch Dep Closure, Steady-State Fusion & Parent CSE
// ============================================================================

/**
 * Collect branch condition dep masks with transitive closure over same-table
 * useMemo columns. If `<If when={isAlive}>` depends on `isAlive = useMemo(() => hp > 0)`,
 * a change in `hp` can flip the branch this pass and MUST route to the lifecycle path.
 */
export function collectTransitiveBranchDepMasks(
  seg: SystemSegment,
  table: TableSpec,
  segments: readonly SystemSegment[],
  tableColBits: ReadonlyMap<number, ReadonlyMap<string, ColBitInfo>>,
): Map<string, DepMaskEntry> {
  const branchDeps: ColumnRef[] = [];
  const visitedBranchMemo = new Set<string>();
  const queueBranchDeps: ColumnRef[] = [];

  for (const bid of seg.branchIds) {
    const br = table.branches.find((b) => b.id === bid)!;
    for (const d of br.deps) queueBranchDeps.push(d);
  }
  while (queueBranchDeps.length > 0) {
    const d = queueBranchDeps.pop()!;
    branchDeps.push(d);
    if (d.tableIdx === table.index && !visitedBranchMemo.has(d.colName)) {
      visitedBranchMemo.add(d.colName);
      for (const sIdx of table.segmentIndices) {
        for (const step of segments[sIdx].hookSteps) {
          if (
            step.kind === "memo" &&
            (step.colName === d.colName ||
              step.recordFields?.some((f) => f.colName === d.colName))
          ) {
            for (const up of step.deps) queueBranchDeps.push(up);
          }
        }
      }
    }
  }
  return collectDepMasks(branchDeps, tableColBits);
}

/**
 * M2 Steady-State Grouping: coalesces same-dependency + same-guard steps into
 * tight columnar operator groups using static RAW / WAR / WAW + side-effect
 * commutativity analysis.
 */
export function planSteadyGroups(
  seg: SystemSegment,
  table: TableSpec,
  segTracksHostDirty: boolean,
  tableColBits: ReadonlyMap<number, ReadonlyMap<string, ColBitInfo>>,
): SteadyGroup[] {
  const normalizeDeps = (
    rawDeps: readonly ColumnRef[],
  ): { deps: ColumnRef[]; depsKey: string } => {
    const seen = new Map<string, ColumnRef>();
    for (const d of rawDeps) {
      const k = `${d.tableIdx}:${d.colName}`;
      if (!seen.has(k)) seen.set(k, d);
    }
    const keys = [...seen.keys()].sort();
    return {
      deps: keys.map((k) => seen.get(k)!),
      depsKey: keys.join("|"),
    };
  };

  const steadySteps: SteadyStep[] = [];
  // 1. Unguarded hook steps (in exact source order)
  // 2. Guarded hook steps (in exact source order; branch states are guaranteed constant in steady path)
  const orderedHookSteps = [
    ...seg.hookSteps.filter((s) => !s.guard),
    ...seg.hookSteps.filter((s) => Boolean(s.guard)),
  ];
  for (const step of orderedHookSteps) {
    if (step.deps.length === 0) continue;
    const { deps, depsKey } = normalizeDeps(step.deps);
    const readsSelfCols = new Set<string>();
    for (const d of deps) {
      if (d.tableIdx === table.index) readsSelfCols.add(d.colName);
    }
    if (step.selfColReads) {
      for (const col of step.selfColReads) readsSelfCols.add(col);
    }
    const writesSelfMemos =
      step.kind === "memo"
        ? step.recordFields
          ? step.recordFields.map((f) => f.colName)
          : step.colName
            ? [step.colName]
            : []
        : [];
    steadySteps.push({
      kind: step.kind,
      guard: step.guard,
      guardKey: step.guard ? `${step.guard.branchId}:${step.guard.state}` : "",
      deps,
      depsKey,
      depMasks: collectDepMasks(deps, tableColBits),
      writesSelfMemo: step.kind === "memo" ? (step.colName ?? null) : null,
      ...(writesSelfMemos.length > 0 ? { writesSelfMemos } : {}),
      readsSelfCols,
      isPure: step.kind === "memo",
      usesId: step.usesId,
      hookStep: step,
    });
  }

  // 3. Dynamic sink dirty steps (pure bitmask writes to __hostDirtyW)
  if (segTracksHostDirty) {
    for (const h of seg.hosts) {
      for (const p of h.props) {
        if (!p.dynamicMeta || p.deps.length === 0) continue;
        const { deps, depsKey } = normalizeDeps(p.deps);
        const readsSelfCols = new Set<string>();
        for (const d of deps) {
          if (d.tableIdx === table.index) readsSelfCols.add(d.colName);
        }
        steadySteps.push({
          kind: "sinkDirty",
          guard: h.guard,
          guardKey: h.guard ? `${h.guard.branchId}:${h.guard.state}` : "",
          deps,
          depsKey,
          depMasks: collectDepMasks(deps, tableColBits),
          writesSelfMemo: null,
          readsSelfCols,
          isPure: true,
          usesId: false,
          sinkDirtyCol: p.dynamicMeta.dirtyColName,
          sinkBitMask: p.dynamicMeta.bitMask,
        });
      }
    }
  }

  // Static read/write + side-effect commutativity check: can step A (earlier) safely swap past step B (later)?
  const canSwapSteps = (a: SteadyStep, b: SteadyStep): boolean => {
    // Side-effecting effects must NEVER be reordered relative to each other
    if (!a.isPure && !b.isPure) return false;
    // RAW: if A writes a self memo column that B reads (in deps or body), A must precede B
    const aWrites = a.writesSelfMemos ?? (a.writesSelfMemo ? [a.writesSelfMemo] : []);
    const bWrites = b.writesSelfMemos ?? (b.writesSelfMemo ? [b.writesSelfMemo] : []);
    // RAW: if A writes a self memo column that B reads, A must remain before B
    for (const w of aWrites) {
      if (b.readsSelfCols.has(w)) return false;
    }
    // WAR: if B writes a self memo column that A reads, B must remain after A
    for (const w of bWrites) {
      if (a.readsSelfCols.has(w)) return false;
    }
    // WAW: never reorder two writes to the same memo column
    for (const wa of aWrites) {
      if (bWrites.includes(wa)) return false;
    }
    return true;
  };

  const steadyGroups: SteadyGroup[] = [];
  for (const s of steadySteps) {
    let merged = false;

    // Strategy 1: Pull `s` backward across swappable groups to coalesce with an existing matching group
    for (let gIdx = steadyGroups.length - 1; gIdx >= 0; gIdx--) {
      const cand = steadyGroups[gIdx];
      if (cand.guardKey === s.guardKey && cand.depsKey === s.depsKey) {
        cand.steps.push(s);
        merged = true;
        break;
      }
      let crossable = true;
      for (const mid of cand.steps) {
        if (!canSwapSteps(mid, s)) {
          crossable = false;
          break;
        }
      }
      if (!crossable) break;
    }

    // Strategy 2: If `s` itself couldn't pull backward (e.g. side-effecting effect),
    // check if an earlier matching group can safely slide forward to coalesce right before `s`!
    if (!merged) {
      for (let gIdx = steadyGroups.length - 1; gIdx >= 0; gIdx--) {
        const cand = steadyGroups[gIdx];
        if (cand.guardKey !== s.guardKey || cand.depsKey !== s.depsKey) continue;
        let slideable = true;
        for (let mIdx = gIdx + 1; mIdx < steadyGroups.length && slideable; mIdx++) {
          for (const gStep of cand.steps) {
            for (const mid of steadyGroups[mIdx].steps) {
              if (!canSwapSteps(gStep, mid)) {
                slideable = false;
                break;
              }
            }
            if (!slideable) break;
          }
        }
        if (slideable) {
          steadyGroups.splice(gIdx, 1);
          cand.steps.push(s);
          steadyGroups.push(cand);
          merged = true;
        }
        break;
      }
    }

    if (!merged) {
      steadyGroups.push({
        guard: s.guard,
        guardKey: s.guardKey,
        deps: s.deps,
        depsKey: s.depsKey,
        depMasks: s.depMasks,
        steps: [s],
      });
    }
  }

  return steadyGroups;
}

/**
 * Pure CSE for direct 1-hop ancestor row lookups inside any loop body of a `<List>` child table.
 * Extracts `__pRow` (direct parent via `__parentId`) and `__aRow_<k>` (ancestor k via `__ancId_<k>`)
 * whenever a lookup appears >= 2 times.
 */
export function applyParentRowCSE(
  tables: readonly TableSpec[],
  table: TableSpec,
  bodyLines: string[],
  decls: string[],
  insertIndent: string,
): string[] {
  if (!table.isLoop || table.parentTableIdx === undefined) return bodyLines;

  const declStmts = parseJsStmts(decls.join("\n"));
  const idToRowVarByArch = new Map<string, string>();
  const selfColVarByName = new Map<string, string>();
  for (const st of declStmts) {
    if (st.type !== "VariableDeclaration" || st.declarations.length !== 1) continue;
    const d = st.declarations[0];
    if (d.id?.type !== "Identifier" || !d.init) continue;
    const varName: string = d.id.name;
    const init = d.init;
    if (
      init.type === "MemberExpression" &&
      !init.computed &&
      init.object?.type === "Identifier" &&
      init.property?.type === "Identifier" &&
      init.property.name === "idToRow"
    ) {
      idToRowVarByArch.set(init.object.name, varName);
    } else if (
      init.type === "MemberExpression" &&
      !init.computed &&
      init.property?.type === "Identifier" &&
      init.object?.type === "MemberExpression" &&
      !init.object.computed &&
      init.object.object?.type === "Identifier" &&
      init.object.object.name === table.archVar &&
      init.object.property?.type === "Identifier" &&
      init.object.property.name === "cols"
    ) {
      selfColVarByName.set(init.property.name, varName);
    }
  }

  const candidates: Array<{ ancIdx: number; fkCol: string; rowVarName: string }> = [
    { ancIdx: table.parentTableIdx, fkCol: "__parentId", rowVarName: "__pRow" },
  ];
  for (const ancIdx of [...table.ancestorIdCols].sort((a, b) => a - b)) {
    candidates.push({
      ancIdx,
      fkCol: `__ancId_${ancIdx}`,
      rowVarName: `__aRow_${ancIdx}`,
    });
  }

  const stmts = parseJsStmts(bodyLines.join("\n"));
  if (stmts.length !== 1 || stmts[0].type !== "ForStatement") {
    return bodyLines;
  }
  const forBody = stmts[0].body;
  if (!forBody || forBody.type !== "BlockStatement") return bodyLines;

  const insertedDeclNodes: any[] = [];
  for (const { ancIdx, fkCol, rowVarName } of candidates) {
    const ancTable = tables[ancIdx];
    const pIdToRowVar = idToRowVarByArch.get(ancTable.archVar);
    const fkColVar = selfColVarByName.get(fkCol);
    if (!pIdToRowVar || !fkColVar) continue;

    const isParentRowLookup = (node: any): boolean =>
      node?.type === "MemberExpression" &&
      node.computed &&
      node.object?.type === "Identifier" &&
      node.object.name === pIdToRowVar &&
      node.property?.type === "MemberExpression" &&
      node.property.computed &&
      node.property.object?.type === "Identifier" &&
      node.property.object.name === fkColVar &&
      node.property.property?.type === "Identifier" &&
      node.property.property.name === "__r";

    let hits = 0;
    walk(forBody as any, {
      enter(node: any) {
        if (isParentRowLookup(node)) {
          hits++;
          this.skip();
        }
      },
    });
    if (hits < 2) continue;

    walk(forBody as any, {
      enter(node: any) {
        if (isParentRowLookup(node)) {
          this.replace(b.id(rowVarName, node.loc) as any);
          this.skip();
        }
      },
    });
    insertedDeclNodes.push(
      b.varDecl(
        "const",
        rowVarName,
        b.idx(b.id(pIdToRowVar), b.idx(b.id(fkColVar), "__r")),
      ),
    );
  }

  if (insertedDeclNodes.length === 0) return bodyLines;

  // Insert right after `const __r = __dRows[__di]` / `const __st = ...` / leading `if (...) continue;` guards
  const bodyArr: any[] = forBody.body;
  let insertAt = 0;
  for (let i = 0; i < bodyArr.length; i++) {
    const s = bodyArr[i];
    if (
      s.type === "VariableDeclaration" &&
      (s.declarations?.[0]?.id?.name === "__r" ||
        s.declarations?.[0]?.id?.name === "__st")
    ) {
      insertAt = i + 1;
      continue;
    }
    if (
      s.type === "IfStatement" &&
      !s.alternate &&
      (s.consequent?.type === "ContinueStatement" ||
        (s.consequent?.type === "BlockStatement" &&
          s.consequent.body?.length === 1 &&
          s.consequent.body[0]?.type === "ContinueStatement"))
    ) {
      insertAt = i + 1;
      continue;
    }
    break;
  }
  bodyArr.splice(insertAt, 0, ...insertedDeclNodes);

  const baseIndent = insertIndent.length >= 2 ? insertIndent.slice(0, -2) : "";
  return printExpr(stmts[0])
    .split("\n")
    .map((l) => `${baseIndent}${l}`);
}

/**
 * Zero-hop Singleton Root Fast Path:
 * When a steady-state child loop reads from the root table (`tables[0]`), guard with
 * `if (Root_Table.count === 1)`: replace root row lookups with constant `0`, hoist
 * read-only root column loads (`const __r0_i = __lK[0]`) outside the `for` loop, and
 * hoist a top-level loop-invariant `if (...)` guard outside the `for` loop.
 * Falls back to the O(1) 1-hop `__parentId`/`__ancId_0` loop if `Root_Table.count !== 1`.
 */
export function applySingletonRootFastPath(
  tables: readonly TableSpec[],
  table: TableSpec,
  decls: string[],
  bodyLines: string[],
  indent: string,
): string[] {
  const rootTable = tables[0];
  if (!table.isLoop || !rootTable || rootTable.isLoop) return bodyLines;

  const isDirectRoot = table.parentTableIdx === 0;
  if (!isDirectRoot && !table.ancestorIdCols.has(0)) return bodyLines;

  const rootFkCol = isDirectRoot ? "__parentId" : "__ancId_0";
  const rootRowVar = isDirectRoot ? "__pRow" : "__aRow_0";

  // Parse hoisted decls to extract variable bindings cleanly via AST (zero regex)
  const declStmts = parseJsStmts(decls.join("\n"));
  let rootIdToRowVar: string | null = null;
  let rootFkColVar: string | null = null;
  const rootColVars: string[] = [];

  for (const st of declStmts) {
    if (st.type !== "VariableDeclaration" || st.declarations.length !== 1) continue;
    const d = st.declarations[0];
    if (d.id?.type !== "Identifier" || !d.init) continue;
    const varName: string = d.id.name;
    const init = d.init;
    if (
      init.type === "MemberExpression" &&
      !init.computed &&
      init.object?.type === "Identifier" &&
      init.object.name === rootTable.archVar &&
      init.property?.type === "Identifier" &&
      init.property.name === "idToRow"
    ) {
      rootIdToRowVar = varName;
    } else if (
      init.type === "MemberExpression" &&
      !init.computed &&
      init.property?.type === "Identifier" &&
      init.object?.type === "MemberExpression" &&
      !init.object.computed &&
      init.object.property?.type === "Identifier" &&
      init.object.property.name === "cols" &&
      init.object.object?.type === "Identifier"
    ) {
      if (
        init.object.object.name === table.archVar &&
        init.property.name === rootFkCol
      ) {
        rootFkColVar = varName;
      } else if (init.object.object.name === rootTable.archVar) {
        rootColVars.push(varName);
      }
    }
  }
  if (!rootIdToRowVar || !rootFkColVar) return bodyLines;

  // Parse bodyLines into AST and transform root lookups -> 0
  const fastStmts = parseJsStmts(bodyLines.join("\n"));
  let usesRoot = false;

  const isInlineRootLookup = (node: any): boolean =>
    node?.type === "MemberExpression" &&
    node.computed &&
    node.object?.type === "Identifier" &&
    node.object.name === rootIdToRowVar &&
    node.property?.type === "MemberExpression" &&
    node.property.computed &&
    node.property.object?.type === "Identifier" &&
    node.property.object.name === rootFkColVar &&
    node.property.property?.type === "Identifier" &&
    node.property.property.name === "__r";

  for (let i = 0; i < fastStmts.length; i++) {
    fastStmts[i] = walk(fastStmts[i] as any, {
      enter(node: any, parent: any) {
        // Remove `const <rootRowVar> = rootIdToRowVar[rootFkColVar[__r]];`
        if (
          node.type === "VariableDeclaration" &&
          node.declarations?.length === 1 &&
          node.declarations[0].id?.type === "Identifier" &&
          node.declarations[0].id.name === rootRowVar &&
          isInlineRootLookup(node.declarations[0].init)
        ) {
          usesRoot = true;
          this.remove();
          return;
        }
        if (isInlineRootLookup(node)) {
          usesRoot = true;
          this.replace(b.lit(0, node.loc) as any);
          this.skip();
          return;
        }
        if (
          node.type === "Identifier" &&
          node.name === rootRowVar &&
          !(parent?.type === "MemberExpression" && !parent.computed && parent.property === node)
        ) {
          usesRoot = true;
          this.replace(b.lit(0, node.loc) as any);
          this.skip();
        }
      },
    }) as any;
  }
  if (!usesRoot) return bodyLines;

  // Hoist read-only root column loads `colVar[0]` outside the loop via AST
  const isColZeroAccess = (node: any, colVar: string): boolean =>
    node?.type === "MemberExpression" &&
    node.computed &&
    node.object?.type === "Identifier" &&
    node.object.name === colVar &&
    node.property?.type === "Literal" &&
    node.property.value === 0;

  const fastPreLoop: string[] = [];
  let r0Seq = 0;
  for (const colVar of rootColVars) {
    let readCount = 0;
    let mutated = false;
    for (const st of fastStmts) {
      walk(st as any, {
        enter(node: any, parent: any) {
          if (isColZeroAccess(node, colVar)) {
            readCount++;
            if (
              (parent?.type === "AssignmentExpression" && parent.left === node) ||
              (parent?.type === "UpdateExpression" && parent.argument === node)
            ) {
              mutated = true;
            }
          }
        },
      });
    }
    if (readCount === 0 || mutated) continue;
    const scalarVar = `__r0_${r0Seq++}`;
    fastPreLoop.push(`${indent}  const ${scalarVar} = ${colVar}[0];`);
    for (let i = 0; i < fastStmts.length; i++) {
      fastStmts[i] = walk(fastStmts[i] as any, {
        enter(node: any) {
          if (isColZeroAccess(node, colVar)) {
            this.replace(b.id(scalarVar, node.loc) as any);
            this.skip();
          }
        },
      }) as any;
    }
  }

  // Hoist a single top-level loop-invariant `if (<cond>) { ... }` guard outside the `for` loop via AST
  if (
    fastStmts.length === 1 &&
    fastStmts[0].type === "ForStatement" &&
    fastStmts[0].body?.type === "BlockStatement" &&
    fastStmts[0].body.body?.length === 1 &&
    fastStmts[0].body.body[0].type === "IfStatement" &&
    !fastStmts[0].body.body[0].alternate
  ) {
    const forNode = fastStmts[0];
    const ifNode = forNode.body.body[0];
    let hasLoopDep = false;
    walk(ifNode.test as any, {
      enter(node: any, parent: any) {
        if (
          node.type === "Identifier" &&
          !(parent?.type === "MemberExpression" && !parent.computed && parent.property === node)
        ) {
          const n: string = node.name;
          if (
            n === "__r" ||
            n === "__di" ||
            n === "__pRow" ||
            n.startsWith("__aRow_") ||
            /^__l\d+$/.test(n)
          ) {
            hasLoopDep = true;
          }
        }
      },
    });
    if (!hasLoopDep) {
      const innerStmts =
        ifNode.consequent?.type === "BlockStatement"
          ? ifNode.consequent.body
          : [ifNode.consequent];
      forNode.body = b.block(innerStmts);
      fastStmts[0] = b.ifStmt(ifNode.test, [forNode]);
    }
  }

  const fastBody = fastStmts
    .map((s) => printExpr(s))
    .join("\n")
    .split("\n")
    .map((l) => `${indent}  ${l}`);

  const out: string[] = [];
  out.push(`${indent}if (${rootTable.archVar}.count === 1) {`);
  for (const l of fastPreLoop) out.push(l);
  for (const l of fastBody) out.push(`  ${l}`);
  out.push(`${indent}} else {`);
  for (const l of bodyLines) out.push(`  ${l}`);
  out.push(`${indent}}`);
  return out;
}
