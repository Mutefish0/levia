import type { AtomicType } from "levia-js";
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
  const selfColReadRe = new RegExp(
    `\\b${table.archVar}\\.cols\\.([A-Za-z_$][\\w$]*)\\b`,
    "g",
  );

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
    for (const m of step.sysCode.matchAll(selfColReadRe)) {
      readsSelfCols.add(m[1]);
    }
    if (step.recordFields) {
      for (const rf of step.recordFields) {
        if (rf.sysFieldExpr) {
          for (const m of rf.sysFieldExpr.matchAll(selfColReadRe)) {
            readsSelfCols.add(m[1]);
          }
        }
      }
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

  let out = bodyLines;
  const insertedDecls: string[] = [];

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

  for (const { ancIdx, fkCol, rowVarName } of candidates) {
    const ancTable = tables[ancIdx];
    const pIdToRowDecl = decls.find((d) =>
      d.endsWith(`= ${ancTable.archVar}.idToRow;`),
    );
    const fkColDecl = decls.find((d) =>
      d.endsWith(`= ${table.archVar}.cols.${fkCol};`),
    );
    if (!pIdToRowDecl || !fkColDecl) continue;

    const pIdToRowVar = pIdToRowDecl.match(/const (\w+)/)![1];
    const fkColVar = fkColDecl.match(/const (\w+)/)![1];
    const parentRowExpr = `${pIdToRowVar}[${fkColVar}[__r]]`;

    let hits = 0;
    for (const l of out) {
      let idx = l.indexOf(parentRowExpr);
      while (idx !== -1) {
        hits++;
        idx = l.indexOf(parentRowExpr, idx + parentRowExpr.length);
      }
    }
    if (hits < 2) continue;

    out = out.map((l) => l.replaceAll(parentRowExpr, rowVarName));
    insertedDecls.push(`${insertIndent}const ${rowVarName} = ${parentRowExpr};`);
  }

  if (insertedDecls.length === 0) return bodyLines;

  let insertAt = out.findIndex((l) => l.includes("if (__st === 3) continue;"));
  if (insertAt === -1) {
    const guardContinueIdx = out.findIndex(
      (l) => l.includes("!== ") && l.includes("continue;"),
    );
    if (guardContinueIdx !== -1) {
      insertAt = guardContinueIdx;
    } else {
      const sparseRowIdx = out.findIndex((l) =>
        l.includes("const __r = __dRows[__di];"),
      );
      insertAt =
        sparseRowIdx !== -1
          ? sparseRowIdx
          : out.findIndex((l) => l.includes("for (let __r ="));
    }
  }
  if (insertAt !== -1) {
    out.splice(insertAt + 1, 0, ...insertedDecls);
  }
  return out;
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

  const rootIdToRowDecl = decls.find((d) =>
    d.endsWith(`= ${rootTable.archVar}.idToRow;`),
  );
  const rootFkColDecl = decls.find((d) =>
    d.endsWith(`= ${table.archVar}.cols.${rootFkCol};`),
  );
  if (!rootIdToRowDecl || !rootFkColDecl) return bodyLines;

  const rootIdToRowVar = rootIdToRowDecl.match(/const (\w+)/)![1];
  const rootFkColVar = rootFkColDecl.match(/const (\w+)/)![1];
  const inlineLookup = `${rootIdToRowVar}[${rootFkColVar}[__r]]`;
  const extractedDeclPrefix = `const ${rootRowVar} = ${inlineLookup};`;

  const usesRoot = bodyLines.some(
    (l) => l.includes(inlineLookup) || l.includes(extractedDeclPrefix),
  );
  if (!usesRoot) return bodyLines;

  // Build fast-path body with root row = 0
  const rootRowWordRe = new RegExp(`\\b${rootRowVar}\\b`, "g");
  let fastBody: string[] = [];
  for (const line of bodyLines) {
    if (line.trim() === extractedDeclPrefix) continue;
    fastBody.push(
      line.replaceAll(inlineLookup, "0").replace(rootRowWordRe, "0"),
    );
  }

  // Hoist read-only root column loads `__lK[0]` outside the loop
  const rootColRe = new RegExp(
    `^\\s*const (\\w+) = ${rootTable.archVar}\\.cols\\.([\\w$]+);$`,
  );
  const fastPreLoop: string[] = [];
  let r0Seq = 0;
  for (const d of decls) {
    const m = d.match(rootColRe);
    if (!m) continue;
    const colVar = m[1];
    const access = `${colVar}[0]`;
    if (!fastBody.some((l) => l.includes(access))) continue;
    // Skip hoisting if this root column is mutated inside the loop
    const writeRe = new RegExp(
      `\\b${colVar}\\[0\\]\\s*(?:=(?!=)|\\+=|-=|\\*=|\\|=|&=|\\+\\+|--)|(?:\\+\\+|--)\\s*${colVar}\\[0\\]`,
    );
    if (fastBody.some((l) => writeRe.test(l))) continue;
    const scalarVar = `__r0_${r0Seq++}`;
    fastPreLoop.push(`${indent}  const ${scalarVar} = ${access};`);
    fastBody = fastBody.map((l) => l.replaceAll(access, scalarVar));
  }

  // Hoist a single top-level loop-invariant `if (<cond>) { ... }` guard outside the `for` loop
  if (
    fastBody.length >= 4 &&
    fastBody[0].trimStart().startsWith("for (let ") &&
    fastBody[fastBody.length - 1].trim() === "}" &&
    fastBody[1].trimStart().startsWith("if (") &&
    fastBody[1].trimEnd().endsWith(") {") &&
    fastBody[fastBody.length - 2].trim() === "}"
  ) {
    // Verify fastBody[1] closes at fastBody[fastBody.length - 2] (not earlier)
    let depth = 0;
    let closesEarly = false;
    for (let i = 1; i < fastBody.length - 1; i++) {
      for (const ch of fastBody[i]) {
        if (ch === "{") depth++;
        else if (ch === "}") depth--;
      }
      if (depth === 0 && i < fastBody.length - 2) {
        closesEarly = true;
        break;
      }
    }
    const ifHeader = fastBody[1].trim();
    const condExpr = ifHeader.slice(4, -3);
    const isLoopInvariant =
      !closesEarly &&
      !/\b__r\b|\b__di\b|\b__pRow\b|\b__aRow_\d+\b|\b__l\d+\b/.test(condExpr);
    if (isLoopInvariant) {
      const inner = fastBody.slice(2, -2).map((l) => (l.startsWith("  ") ? l.slice(2) : l));
      fastBody = [
        `${indent}${ifHeader}`,
        `  ${fastBody[0]}`,
        ...inner.map((l) => `  ${l}`),
        `  ${fastBody[fastBody.length - 1]}`,
        `${indent}}`,
      ];
    }
  }

  const out: string[] = [];
  out.push(`${indent}if (${rootTable.archVar}.count === 1) {`);
  for (const l of fastPreLoop) out.push(l);
  for (const l of fastBody) out.push(`  ${l}`);
  out.push(`${indent}} else {`);
  for (const l of bodyLines) out.push(`  ${l}`);
  out.push(`${indent}}`);
  return out;
}
