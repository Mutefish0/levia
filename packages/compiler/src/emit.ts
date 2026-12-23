import type {
  CompileProgramOptions,
  CompileResult,
  HostGuardIR,
} from "./ir.js";
import { extractStaticLiteral } from "./ast.js";
import {
  createGenericBackend,
  type BackendEmitContext,
  type CompilerBackend,
} from "./backend.js";
import { CodeEmitter } from "./emitter.js";
import {
  branchGenCol,
  coerceExpr,
  collectDepMasks,
  ensureAncestorIdCol,
  formatColRead,
  hoistLoopAccesses,
  isExactInequalitySafe,
  makeRowAccessExpr,
  sameMaskMap,
  type ColBitInfo,
  type ColumnRef,
  type DepMaskEntry,
  type DynamicHostPropMeta,
  type FlattenedBranch,
  type FlattenedResource,
  type FlattenedHookStep,
  type FlattenedHost,
  type FlattenedHostProp,
  type OptimizedProgram,
  type SteadyGroup,
  type SteadyStep,
  type SystemSegment,
  type TableSpec,
} from "./plan.js";
import {
  applyParentRowCSE,
  applySingletonRootFastPath,
  collectTransitiveBranchDepMasks,
  planSteadyGroups,
} from "./optimize.js";

export function emitProgram(
  optimized: OptimizedProgram,
  options?: CompileProgramOptions,
): CompileResult {
  const {
    rootComp,
    rootTable,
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
    tableSubscribedMasks,
  } = optimized;

  const backend: CompilerBackend = options?.backend ?? createGenericBackend();
  const useTemplateFeature = Boolean(
    backend.supportsTemplates &&
      backend.emitTemplateDecl &&
      backend.emitInstantiateTemplate &&
      backend.emitInsertHost,
  );

  const tableHasRowSel = (t: TableSpec): boolean =>
    t.isLoop && (tableMaskWordCounts.get(t.index)?.totalWords ?? 0) > 0;
  const segHasSinkSel = (seg: SystemSegment): boolean =>
    tables[seg.tableIdx].isLoop && Boolean(segHasDynamicHostProps.get(seg.index));

  // === Host Template Protocol Planner (enabled when backend.supportsTemplates === true) ===
  // Pure renderer-agnostic HostTemplateNode blueprints — zero DOM/HTML knowledge in compiler.

  function guardKeyOf(g?: { branchId: string; state: 1 | 2 }): string {
    return g ? `${g.branchId}:${g.state}` : "";
  }

  interface BlueprintNodeJson {
    tag: string;
    props?: Array<[string, string | boolean]>;
    children?: BlueprintNodeJson[];
    slot?: number;
  }

  interface TemplateNodeSpec {
    host: FlattenedHost;
    /** Slot index in reusable slots array (-1 if node needs neither ref col nor runtime props) */
    slot: number;
    /** Runtime props NOT baked into the blueprint */
    runtimeProps: FlattenedHostProp[];
    /** Whether this host needs a table ref column */
    needsCol: boolean;
  }

  interface HostTemplateSpec {
    varName: string;
    slotsVar: string;
    slotCount: number;
    slotPropNames: string[][];
    tableIdx: number;
    root: FlattenedHost;
    isRoot?: boolean;
    blueprint: BlueprintNodeJson;
    nodes: TemplateNodeSpec[];
  }

  const hostTemplatesByRootKey = new Map<string, HostTemplateSpec>();
  const hostTemplateMemberToRootKey = new Map<string, string>();
  const tableRequiredHostCols = new Map<number, Set<string>>();
  const tableClearContainerMeta = new Map<
    number,
    { parentTableIdx: number; parentHostCol: string; rootHostCols: string[] }
  >();

  if (useTemplateFeature) {
    // 1. Identify which hosts MUST keep a table ref column
    for (const t of tables) {
      const req = new Set<string>();
      for (const h of t.hosts) {
        if (h.props.some((p) => Boolean(p.dynamicMeta))) req.add(h.colName);
      }
      for (const lt of tables) {
        if (lt.parentTableIdx === t.index) {
          if (lt.parentHostCol) req.add(lt.parentHostCol);
          if (lt.anchorHostCol) req.add(lt.anchorHostCol);
        }
      }
      for (const h of t.hosts) {
        if (h.nextSiblingHostCol) req.add(h.nextSiblingHostCol);
        if (h.parentHostCol) {
          const parentH = t.hosts.find((p) => p.colName === h.parentHostCol);
          if (
            parentH &&
            (parentH.segmentIdx !== h.segmentIdx ||
              guardKeyOf(parentH.guard) !== guardKeyOf(h.guard))
          ) {
            req.add(parentH.colName);
          }
        }
      }
      tableRequiredHostCols.set(t.index, req);
    }

    // 2. Group maximal static host subtrees per segment & guard into HostTemplateNode blueprints
    for (const seg of segments) {
      const t = tables[seg.tableIdx];
      const reqCols = tableRequiredHostCols.get(t.index)!;
      const segHostByCol = new Map<string, FlattenedHost>();
      const segChildren = new Map<string, FlattenedHost[]>();
      for (const h of seg.hosts) {
        segHostByCol.set(h.colName, h);
      }
      for (const h of seg.hosts) {
        if (!h.parentHostCol) continue;
        const p = segHostByCol.get(h.parentHostCol);
        if (!p || guardKeyOf(p.guard) !== guardKeyOf(h.guard)) continue;
        if (!p.tag || p.tag === "host" || p.tag === "#text") continue;
        let list = segChildren.get(p.colName);
        if (!list) {
          list = [];
          segChildren.set(p.colName, list);
        }
        list.push(h);
      }

      const isTemplateEligible = (h: FlattenedHost): boolean =>
        Boolean(h.tag && h.tag !== "host" && h.tag !== "#text");

      for (const h of seg.hosts) {
        if (!isTemplateEligible(h)) continue;
        const hasChildren = (segChildren.get(h.colName)?.length ?? 0) > 0;
        if (!hasChildren) continue;
        if (h.parentHostCol) {
          const p = segHostByCol.get(h.parentHostCol);
          if (p && guardKeyOf(p.guard) === guardKeyOf(h.guard) && isTemplateEligible(p)) {
            continue;
          }
        }

        reqCols.add(h.colName); // template root always keeps its ref column
        const nodes: TemplateNodeSpec[] = [];
        const rootKey = `${t.index}:${h.colName}`;
        let nextSlot = 0;

        const buildNode = (cur: FlattenedHost): BlueprintNodeJson => {
          const children = segChildren.get(cur.colName) ?? [];
          const staticProps: Array<[string, string | boolean]> = [];
          const runtimeProps: FlattenedHostProp[] = [];

          for (const p of cur.props) {
            if (!p.isEvent && !p.dynamicMeta) {
              const lit = extractStaticLiteral(p.mountCode);
              if (p.propName === "textContent" && children.length === 0 && typeof lit === "string") {
                staticProps.push(["textContent", lit]);
                continue;
              }
              if (
                p.propName !== "textContent" &&
                p.propName !== "text" &&
                (backend.canBakeTemplateProp
                  ? backend.canBakeTemplateProp(cur.tag ?? "host", p.propName)
                  : true) &&
                lit !== null
              ) {
                staticProps.push([p.propName, lit]);
                continue;
              }
            }
            runtimeProps.push(p);
          }

          const needsCol = reqCols.has(cur.colName);
          const slot = needsCol || runtimeProps.length > 0 ? nextSlot++ : -1;
          nodes.push({ host: cur, slot, runtimeProps, needsCol });

          const bp: BlueprintNodeJson = {
            tag: cur.tag ?? "host",
            ...(staticProps.length > 0 ? { props: staticProps } : {}),
            ...(slot >= 0 ? { slot } : {}),
          };
          if (children.length > 0) {
            bp.children = children.map((child) => {
              hostTemplateMemberToRootKey.set(`${t.index}:${child.colName}`, rootKey);
              return buildNode(child);
            });
          }
          return bp;
        };

        const blueprint = buildNode(h);
        const slotPropNames: string[][] = Array.from({ length: nextSlot }, () => []);
        for (const ns of nodes) {
          if (ns.slot >= 0) {
            slotPropNames[ns.slot] = ns.runtimeProps.map((p) => p.propName);
          }
        }
        hostTemplatesByRootKey.set(rootKey, {
          varName: `__tmpl_${t.name}_${h.colName}`,
          slotsVar: `__slots_${t.name}_${h.colName}`,
          slotCount: nextSlot,
          slotPropNames,
          tableIdx: t.index,
          root: h,
          isRoot: !t.isLoop && !h.parentHostCol && !h.guard,
          blueprint,
          nodes,
        });
      }
    }

    // Ensure non-template hosts keep their ref column
    for (const t of tables) {
      const reqCols = tableRequiredHostCols.get(t.index)!;
      for (const h of t.hosts) {
        if (!hostTemplateMemberToRootKey.has(`${t.index}:${h.colName}`)) {
          reqCols.add(h.colName);
        }
      }
    }

    // 3. Identify <List> tables that exclusively own their parent container (enabling clearChildren protocol)
    if (backend.emitClearChildren) {
      for (const t of tables) {
        if (!t.isLoop || !t.parentHostCol || t.parentTableIdx === undefined) continue;
        const pTable = tables[t.parentTableIdx];
        const hasOtherParentHostChild = pTable.hosts.some(
          (h) => h.parentHostCol === t.parentHostCol,
        );
        const hasOtherListSharingParent = tables.some(
          (other) =>
            other.index !== t.index &&
            other.parentTableIdx === t.parentTableIdx &&
            other.parentHostCol === t.parentHostCol,
        );
        const hasNestedFragmentList = tables.some(
          (other) => other.parentTableIdx === t.index && !other.parentHostCol,
        );
        if (!hasOtherParentHostChild && !hasOtherListSharingParent && !hasNestedFragmentList) {
          const rootHostCols = t.hosts
            .filter(
              (h) =>
                !h.parentHostCol &&
                !hostTemplateMemberToRootKey.has(`${t.index}:${h.colName}`),
            )
            .map((h) => h.colName);
          if (rootHostCols.length > 0) {
            tableClearContainerMeta.set(t.index, {
              parentTableIdx: t.parentTableIdx,
              parentHostCol: t.parentHostCol,
              rootHostCols,
            });
          }
        }
      }
    }
  }

  const hostHasTableCol = (tableIdx: number, colName: string): boolean => {
    if (!useTemplateFeature) return true;
    return tableRequiredHostCols.get(tableIdx)?.has(colName) ?? true;
  };

  const emitter = new CodeEmitter();
  const backendCtx: BackendEmitContext = {
    addImport: (spec, ...names) => emitter.addImport(spec, ...names),
    addModuleInit: (stmt) => emitter.addModuleInit(stmt),
  };
  emitter.addRuntimeImport(
    "createTable",
    "defineOperator",
    "registerCompact",
    "registerFinalizer",
    "registerRowMutations",
    "registerSink",
    "registerStagingCommit",
    "registerRootUnmount",
    "scheduleFlush",
  );
  if (tables.some((t) => t.lists.size > 0)) {
    emitter.addRuntimeImport("createList");
  }
  if (tables.some(tableHasRowSel) || segments.some(segHasSinkSel)) {
    emitter.addRuntimeImport("createRowSelection");
  }
  if (options?.extraRuntimeImports) {
    for (const extra of options.extraRuntimeImports) {
      emitter.addRuntimeImport(extra);
    }
  }
  emitter.setPrelude(options?.prelude);
  const lines = emitter.buffer;

  // 0. Emit backend template declarations (when backend.supportsTemplates === true)
  if (hostTemplatesByRootKey.size > 0) {
    for (const tmpl of hostTemplatesByRootKey.values()) {
      lines.push(...backend.emitTemplateDecl!(backendCtx, tmpl));
    }
    lines.push("");
  }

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

  function emitAncestorIdCopies(
    childT: TableSpec,
    parentT: TableSpec,
    childRowVar: string,
    parentRowVar: string,
    indent: string,
  ): string[] {
    const out: string[] = [];
    for (const ancIdx of [...childT.ancestorIdCols].sort((a, b) => a - b)) {
      const srcCol =
        parentT.parentTableIdx === ancIdx ? "__parentId" : `__ancId_${ancIdx}`;
      out.push(
        `${indent}${childT.archVar}.cols.__ancId_${ancIdx}[${childRowVar}] = ${parentT.archVar}.cols.${srcCol}[${parentRowVar}];`,
      );
    }
    return out;
  }

  // 1. Emit Columnar Tables, L1 Column Bitmasks & External Staging Writers
  for (const t of tables) {
    const schemaEntries: string[] = [`__state: "u8"`];
    if (t.isLoop) {
      schemaEntries.push(`__parentId: "u32"`);
      for (const ancIdx of [...t.ancestorIdCols].sort((a, b) => a - b)) {
        schemaEntries.push(`__ancId_${ancIdx}: "u32"`);
      }
      schemaEntries.push(`__listItemId: "u32"`);
      if (t.hasListIndex) {
        schemaEntries.push(`__listIndex: "u32"`);
      }
      for (const f of t.itemFields ?? []) {
        schemaEntries.push(`__item_${f.name}: "${f.type}"`);
      }
    }
    for (const { colName, type } of t.atomics.values()) {
      schemaEntries.push(`${colName}: "${type}"`);
      schemaEntries.push(`${colName}__next: "${type}"`);
      if (t.subscribed.has(colName)) {
        schemaEntries.push(`${colName}__prev: "${type}"`);
      }
    }
    for (const { colName, type } of t.memos.values()) {
      schemaEntries.push(`${colName}: "${type}"`);
      if (t.subscribed.has(colName)) {
        schemaEntries.push(`${colName}__prev: "${type}"`);
      }
    }
    for (const { colName } of t.lists.values()) {
      schemaEntries.push(`${colName}: "ref"`);
    }
    for (const br of t.branches) {
      schemaEntries.push(`${br.id}: "u8"`);
      schemaEntries.push(`${br.id}__prev: "u8"`);
      schemaEntries.push(`${branchGenCol(br.id, 1)}: "u32"`);
      if (br.hasAlternate) {
        schemaEntries.push(`${branchGenCol(br.id, 2)}: "u32"`);
      }
    }
    for (const h of t.hosts) {
      if (hostHasTableCol(t.index, h.colName)) {
        schemaEntries.push(`${h.colName}: "ref"`);
      }
      for (const p of h.props) {
        if (p.dynamicMeta) {
          schemaEntries.push(
            `${p.dynamicMeta.committedColName}: "${p.dynamicMeta.committedColType}"`,
          );
        }
      }
    }
    const dirtyWordCount = tableDirtyWords.get(t.index) ?? 0;
    for (let w = 0; w < dirtyWordCount; w++) {
      const totalInTable = t.hosts.reduce(
        (acc, h) => acc + h.props.filter((p) => Boolean(p.dynamicMeta)).length,
        0,
      );
      const colT = dirtyWordCount === 1 && totalInTable <= 8 ? "u8" : "u32";
      schemaEntries.push(`__hostDirty${w}: "${colT}"`);
    }
    for (const r of t.resources) {
      schemaEntries.push(`${r.colName}: "ref"`);
    }
    if (t.resources.length > 0) {
      const resWords = Math.ceil(t.resources.length / 30);
      for (let w = 0; w < resWords; w++) {
        const colT = resWords === 1 && t.resources.length <= 8 ? "u8" : "u32";
        schemaEntries.push(`__resAlive${w}: "${colT}"`);
      }
    }
    for (const sc of t.staticCols) {
      schemaEntries.push(`${sc}: "ref"`);
    }

    lines.push(`export const ${t.archVar} = createTable({`);
    for (const e of schemaEntries) lines.push(`  ${e},`);
    lines.push(`});`);
    lines.push(`let ${t.name}_hasLifecycle = false;`);
    const wordCounts = tableMaskWordCounts.get(t.index)!;
    for (let w = 0; w < wordCounts.baseWords; w++) {
      lines.push(`let ${t.name}_stagedColMask${w} = 0;`);
    }
    for (let w = 0; w < wordCounts.totalWords; w++) {
      lines.push(`let ${t.name}_deltaColMask${w} = 0;`);
      lines.push(`let ${t.name}_prevDeltaColMask${w} = 0;`);
    }
    if (tableHasRowSel(t)) {
      lines.push(`let ${t.name}_stagedSel = createRowSelection();`);
      lines.push(`let ${t.name}_deltaSel = createRowSelection();`);
    }
    if (tableHasGuardedHosts.get(t.index)) {
      lines.push(`const ${t.name}_pendingRemoveHosts = [];`);
    }
    for (const segIdx of t.segmentIndices) {
      if (segHasDynamicHostProps.get(segIdx)) {
        lines.push(`let ${segments[segIdx].name}_hasHostDirty = false;`);
        if (t.isLoop) {
          lines.push(`const ${segments[segIdx].name}_sinkSel = createRowSelection();`);
        }
      }
      if (segHasGuardedResources.get(segIdx)) {
        lines.push(`const ${segments[segIdx].name}_pendingResources = [];`);
      }
    }
    if (t.isLoop) {
      lines.push(`const ${t.name}_itemToEntity = new Map();`);
      if (t.hosts.some((h) => !h.parentHostCol)) {
        lines.push(`const ${t.name}_pendingSwaps = [];`);
      }
    }
    lines.push("");

    const useRowSelOnWrite = tableHasRowSel(t);
    for (const { colName, type, wordIdx, bitMask } of t.atomics.values()) {
      lines.push(`export function ${t.name}_set_${colName}(id, myGen, rawVal) {`);
      lines.push(`  if (${t.archVar}.alive[id] === 0 || ${t.archVar}.gen[id] !== myGen) return;`);
      lines.push(`  const row = ${t.archVar}.idToRow[id];`);
      lines.push(`  ${t.archVar}.cols.${colName}__next[row] = ${coerceExpr(type, "rawVal")};`);
      lines.push(`  ${t.name}_stagedColMask${wordIdx} |= ${bitMask};`);
      if (useRowSelOnWrite) {
        lines.push(`  ${t.name}_stagedSel.mark(row, ${t.archVar}.count);`);
      }
      lines.push(`  scheduleFlush();`);
      lines.push(`}`);
      lines.push("");
      lines.push(`export function ${t.name}_update_${colName}(id, myGen, fn) {`);
      lines.push(`  if (${t.archVar}.alive[id] === 0 || ${t.archVar}.gen[id] !== myGen) return;`);
      lines.push(`  const row = ${t.archVar}.idToRow[id];`);
      const prevRead = formatColRead(`${t.archVar}.cols.${colName}__next[row]`, type);
      lines.push(`  ${t.archVar}.cols.${colName}__next[row] = ${coerceExpr(type, `fn(${prevRead})`)};`);
      lines.push(`  ${t.name}_stagedColMask${wordIdx} |= ${bitMask};`);
      if (useRowSelOnWrite) {
        lines.push(`  ${t.name}_stagedSel.mark(row, ${t.archVar}.count);`);
      }
      lines.push(`  scheduleFlush();`);
      lines.push(`}`);
      lines.push("");
    }
  }

  // Helper: emit dependency diff condition across potentially multiple tables
  // Uses !== for integer/bool TypedArrays, strictly preserves !Object.is for f32/f64!
  function emitDepDiff(
    deps: ColumnRef[],
    fromTableIdx: number,
    opDepMasks?: Map<string, { tableIdx: number; wordIdx: number; mask: number }>,
  ): string {
    if (deps.length === 0) return "false";
    const rowDiff = deps
      .map((d) => {
        const prevAcc = makeRowAccessExpr(
          tables,
          d.tableIdx,
          fromTableIdx,
          `${d.colName}__prev`,
          "__r",
          "__id",
          false,
        );
        const currAcc = makeRowAccessExpr(
          tables,
          d.tableIdx,
          fromTableIdx,
          d.colName,
          "__r",
          "__id",
          false,
        );
        return isExactInequalitySafe(d.type)
          ? `${prevAcc} !== ${currAcc}`
          : `!Object.is(${prevAcc}, ${currAcc})`;
      })
      .join(" || ");

    if (opDepMasks) {
      const stepMasks = collectDepMasks(deps, tableColBits);
      if (stepMasks.size > 0 && !sameMaskMap(stepMasks, opDepMasks)) {
        const maskCond = [...stepMasks.values()]
          .map((m) => `(__dm_${m.tableIdx}_${m.wordIdx} & ${m.mask}) !== 0`)
          .join(" || ");
        return `(${maskCond}) && (${rowDiff})`;
      }
    }
    return rowDiff;
  }

  function emitGuardCondition(
    table: TableSpec,
    guard: HostGuardIR | undefined,
    colSuffix = "",
  ): string {
    if (!guard) return "true";
    return `${table.archVar}.cols.${guard.branchId}${colSuffix}[__r] === ${guard.state}`;
  }

  // 2. Stage 1: registerStagingCommit (L1 Column Bitmap + M3 Sparse Column Jump Table + M4 L2 Row Selection)
  const SPARSE_STAGE_WORD_THRESHOLD = 8;
  const SPARSE_OP_GROUP_THRESHOLD = 12;
  const disposeNames: string[] = [];

  // Reusable single-column staging/sync loop emitter (supports both full-table scan and L2 Selection Vector)
  function emitSingleColCommit(
    c: ColBitInfo,
    mode: "write" | "sync",
    ind: string,
    out: string[],
    useRowSel: boolean,
    wordIdx: number,
  ): void {
    out.push(`${ind}const c_${c.colName} = cols.${c.colName};`);
    if (mode === "write") {
      out.push(`${ind}const c_${c.colName}__next = cols.${c.colName}__next;`);
      if (c.subscribed) {
        out.push(`${ind}const c_${c.colName}__prev = cols.${c.colName}__prev;`);
        if (useRowSel) {
          // If this column ALSO changed in the previous step and current write is sparse,
          // sync prev=curr for the previous step's dirty rows first to prevent ghost triggers!
          out.push(`${ind}if ((__sync${wordIdx} & ${c.bitMask}) !== 0 && !__writeSel.all) {`);
          out.push(`${ind}  if (!__syncSel.all) {`);
          out.push(`${ind}    const __sr = __syncSel.rows; const __sc = __syncSel.count;`);
          out.push(`${ind}    for (let __si = 0; __si < __sc; __si++) { const __r = __sr[__si]; c_${c.colName}__prev[__r] = c_${c.colName}[__r]; }`);
          out.push(`${ind}  } else {`);
          out.push(`${ind}    for (let __r = 0; __r < count; __r++) c_${c.colName}__prev[__r] = c_${c.colName}[__r];`);
          out.push(`${ind}  }`);
          out.push(`${ind}}`);
          out.push(`${ind}if (!__writeSel.all) {`);
          out.push(`${ind}  const __wr = __writeSel.rows; const __wc = __writeSel.count;`);
          out.push(`${ind}  for (let __wi = 0; __wi < __wc; __wi++) {`);
          out.push(`${ind}    const __r = __wr[__wi];`);
          out.push(`${ind}    c_${c.colName}__prev[__r] = c_${c.colName}[__r];`);
          out.push(`${ind}    c_${c.colName}[__r] = c_${c.colName}__next[__r];`);
          out.push(`${ind}  }`);
          out.push(`${ind}} else {`);
          out.push(`${ind}  for (let __r = 0; __r < count; __r++) {`);
          out.push(`${ind}    c_${c.colName}__prev[__r] = c_${c.colName}[__r];`);
          out.push(`${ind}    c_${c.colName}[__r] = c_${c.colName}__next[__r];`);
          out.push(`${ind}  }`);
          out.push(`${ind}}`);
        } else {
          out.push(`${ind}for (let __r = 0; __r < count; __r++) {`);
          out.push(`${ind}  c_${c.colName}__prev[__r] = c_${c.colName}[__r];`);
          out.push(`${ind}  c_${c.colName}[__r] = c_${c.colName}__next[__r];`);
          out.push(`${ind}}`);
        }
      } else {
        if (useRowSel) {
          out.push(`${ind}if (!__writeSel.all) {`);
          out.push(`${ind}  const __wr = __writeSel.rows; const __wc = __writeSel.count;`);
          out.push(`${ind}  for (let __wi = 0; __wi < __wc; __wi++) { const __r = __wr[__wi]; c_${c.colName}[__r] = c_${c.colName}__next[__r]; }`);
          out.push(`${ind}} else {`);
          out.push(`${ind}  for (let __r = 0; __r < count; __r++) c_${c.colName}[__r] = c_${c.colName}__next[__r];`);
          out.push(`${ind}}`);
        } else {
          out.push(`${ind}for (let __r = 0; __r < count; __r++) {`);
          out.push(`${ind}  c_${c.colName}[__r] = c_${c.colName}__next[__r];`);
          out.push(`${ind}}`);
        }
      }
    } else {
      out.push(`${ind}const c_${c.colName}__prev = cols.${c.colName}__prev;`);
      if (useRowSel) {
        out.push(`${ind}if (!__syncSel.all) {`);
        out.push(`${ind}  const __sr = __syncSel.rows; const __sc = __syncSel.count;`);
        out.push(`${ind}  for (let __si = 0; __si < __sc; __si++) { const __r = __sr[__si]; c_${c.colName}__prev[__r] = c_${c.colName}[__r]; }`);
        out.push(`${ind}} else {`);
        out.push(`${ind}  for (let __r = 0; __r < count; __r++) c_${c.colName}__prev[__r] = c_${c.colName}[__r];`);
        out.push(`${ind}}`);
      } else {
        out.push(`${ind}for (let __r = 0; __r < count; __r++) {`);
        out.push(`${ind}  c_${c.colName}__prev[__r] = c_${c.colName}[__r];`);
        out.push(`${ind}}`);
      }
    }
  }

  for (const t of tables) {
    const wordCounts = tableMaskWordCounts.get(t.index)!;
    if (wordCounts.totalWords === 0) continue;
    const subMasks = tableSubscribedMasks.get(t.index)!;
    const colBits = tableColBits.get(t.index)!;
    const useRowSel = tableHasRowSel(t);
    const dName = `__dispose_stage_${t.index}`;
    disposeNames.push(dName);

    lines.push(`const ${dName} = registerStagingCommit(() => {`);
    const anyParts: string[] = [];
    for (let w = 0; w < wordCounts.totalWords; w++) {
      const hasBase = w < wordCounts.baseWords;
      const smVar = `__sm${w}`;
      const syncVar = `__sync${w}`;
      if (hasBase) {
        lines.push(`  const ${smVar} = ${t.name}_stagedColMask${w};`);
        lines.push(`  ${t.name}_stagedColMask${w} = 0;`);
      } else {
        lines.push(`  const ${smVar} = 0;`);
      }
      if (subMasks[w] !== 0) {
        lines.push(`  const ${syncVar} = ${t.name}_prevDeltaColMask${w} & ${subMasks[w]};`);
      } else {
        lines.push(`  const ${syncVar} = 0;`);
      }
      lines.push(`  ${t.name}_deltaColMask${w} = ${smVar};`);
      lines.push(`  ${t.name}_prevDeltaColMask${w} = ${smVar};`);
      anyParts.push(subMasks[w] !== 0 ? `(${smVar} | ${syncVar})` : smVar);
    }
    if (useRowSel) {
      lines.push(
        `  if ((${anyParts.join(" | ")}) === 0) { if (${t.name}_deltaSel.all || ${t.name}_deltaSel.count !== 0) ${t.name}_deltaSel.clear(); return; }`,
      );
      lines.push(`  const count = ${t.archVar}.count;`);
      lines.push(
        `  if (count === 0) { ${t.name}_stagedSel.clear(); ${t.name}_deltaSel.clear(); return; }`,
      );
      lines.push(`  const __syncSel = ${t.name}_deltaSel;`);
      lines.push(`  const __writeSel = ${t.name}_stagedSel;`);
    } else {
      lines.push(`  if ((${anyParts.join(" | ")}) === 0) return;`);
      lines.push(`  const count = ${t.archVar}.count;`);
      lines.push(`  if (count === 0) return;`);
    }
    lines.push(`  const cols = ${t.archVar}.cols;`);

    for (let w = 0; w < wordCounts.totalWords; w++) {
      const colsInWord = [...colBits.values()].filter(
        (c) => c.wordIdx === w && (!c.isView || c.subscribed),
      );
      if (colsInWord.length === 0) continue;

      if (colsInWord.length >= SPARSE_STAGE_WORD_THRESHOLD) {
        // M3 Sparse Column Jump Table: O(changedColsInWord) via w & -w + Math.clz32
        const wordInitExpr =
          w < wordCounts.baseWords
            ? subMasks[w] !== 0
              ? `__sm${w} | __sync${w}`
              : `__sm${w}`
            : `__sync${w}`;
        lines.push(`  {`);
        lines.push(`    let __w = ${wordInitExpr};`);
        lines.push(`    while (__w !== 0) {`);
        lines.push(`      const __bit = __w & -__w;`);
        lines.push(`      __w ^= __bit;`);
        lines.push(`      switch (31 - Math.clz32(__bit)) {`);
        for (const c of colsInWord) {
          const bitPos = 31 - Math.clz32(c.bitMask);
          lines.push(`        case ${bitPos}: {`);
          if (!c.isView && c.subscribed) {
            lines.push(`          if ((__sm${w} & ${c.bitMask}) !== 0) {`);
            emitSingleColCommit(c, "write", "            ", lines, useRowSel, w);
            lines.push(`          } else {`);
            emitSingleColCommit(c, "sync", "            ", lines, useRowSel, w);
            lines.push(`          }`);
          } else if (!c.isView) {
            emitSingleColCommit(c, "write", "          ", lines, useRowSel, w);
          } else {
            emitSingleColCommit(c, "sync", "          ", lines, useRowSel, w);
          }
          lines.push(`          break;`);
          lines.push(`        }`);
        }
        lines.push(`      }`);
        lines.push(`    }`);
        lines.push(`  }`);
      } else {
        const needWordGuard = wordCounts.totalWords > 1;
        const ind = needWordGuard ? "    " : "  ";
        if (needWordGuard) {
          lines.push(`  if ((__sm${w} | __sync${w}) !== 0) {`);
        }
        for (const c of colsInWord) {
          if (!c.isView) {
            lines.push(`${ind}if ((__sm${w} & ${c.bitMask}) !== 0) {`);
            emitSingleColCommit(c, "write", `${ind}  `, lines, useRowSel, w);
            if (c.subscribed) {
              lines.push(`${ind}} else if ((__sync${w} & ${c.bitMask}) !== 0) {`);
              emitSingleColCommit(c, "sync", `${ind}  `, lines, useRowSel, w);
            }
            lines.push(`${ind}}`);
          } else if (c.subscribed) {
            lines.push(`${ind}if ((__sync${w} & ${c.bitMask}) !== 0) {`);
            emitSingleColCommit(c, "sync", `${ind}  `, lines, useRowSel, w);
            lines.push(`${ind}}`);
          }
        }
        if (needWordGuard) {
          lines.push(`  }`);
        }
      }
    }
    if (useRowSel) {
      lines.push(`  __syncSel.clear();`);
      lines.push(`  ${t.name}_deltaSel = __writeSel;`);
      lines.push(`  ${t.name}_stagedSel = __syncSel;`);
    }
    lines.push(`});`);
    lines.push("");
  }

  // 3. Stage 2: registerRowMutations (INSERT / DELETE / TRUNCATE)
  const loopTables = tables.filter((t) => t.isLoop);
  if (loopTables.length > 0) {
    const dName = `__dispose_mutations`;
    disposeNames.push(dName);
    lines.push(`const ${dName} = registerRowMutations(() => {`);
    for (const lt of loopTables) {
      const ownerTable = tables[lt.listOwnerTableIdx!];
      lines.push(`  for (let __pr = 0; __pr < ${ownerTable.archVar}.count; __pr++) {`);
      lines.push(`    const __pid = ${ownerTable.archVar}.rowToId[__pr];`);
      lines.push(`    const __pState = ${ownerTable.archVar}.cols.__state[__pr];`);
      lines.push(`    const __lst = ${ownerTable.archVar}.cols.${lt.listColName}[__pr];`);
      lines.push(`    if (!__lst) continue;`);
      lines.push(`    if (__pState === 3) {`);
      lines.push(`      for (let __cr = 0; __cr < ${lt.archVar}.count; __cr++) {`);
      lines.push(`        if (${lt.archVar}.cols.__parentId[__cr] === __pid) { ${lt.archVar}.cols.__state[__cr] = 3; ${lt.name}_hasLifecycle = true; }`);
      lines.push(`      }`);
      lines.push(`      continue;`);
      lines.push(`    }`);
      lines.push(`    const __batch = __lst.applyCommands();`);
      lines.push(`    for (let __i = 0; __i < __batch.removed.length; __i++) {`);
      lines.push(`      const __eid = ${lt.name}_itemToEntity.get(__batch.removed[__i]);`);
      lines.push(`      if (__eid !== undefined && ${lt.archVar}.alive[__eid] !== 0) {`);
      lines.push(`        ${lt.archVar}.cols.__state[${lt.archVar}.idToRow[__eid]] = 3;`);
      lines.push(`        ${lt.name}_hasLifecycle = true;`);
      lines.push(`      }`);
      lines.push(`    }`);
      if (lt.hasListIndex) {
        lines.push(`    const __baseIdx = __batch.order.length - __batch.added.length;`);
      }
      lines.push(`    if (__batch.added.length > 0) ${lt.archVar}.reserve(${lt.archVar}.count + __batch.added.length);`);
      lines.push(`    for (let __i = 0; __i < __batch.added.length; __i++) {`);
      lines.push(`      const __item = __batch.added[__i];`);
      lines.push(`      const __eid = ${lt.archVar}.alloc();`);
      lines.push(`      const __cr = ${lt.archVar}.idToRow[__eid];`);
      lines.push(`      ${lt.name}_itemToEntity.set(__item.id, __eid);`);
      lines.push(`      ${lt.archVar}.cols.__parentId[__cr] = __pid;`);
      for (const copyLine of emitAncestorIdCopies(lt, ownerTable, "__cr", "__pr", "      ")) {
        lines.push(copyLine);
      }
      lines.push(`      ${lt.archVar}.cols.__listItemId[__cr] = __item.id;`);
      if (lt.hasListIndex) {
        lines.push(`      ${lt.archVar}.cols.__listIndex[__cr] = __baseIdx + __i;`);
      }
      for (const f of lt.itemFields ?? []) {
        const coerced = coerceExpr(f.type, `__item.${f.name}`);
        lines.push(`      ${lt.archVar}.cols.__item_${f.name}[__cr] = ${coerced};`);
      }
      const ltDirtyWords = tableDirtyWords.get(lt.index) ?? 0;
      for (let w = 0; w < ltDirtyWords; w++) {
        lines.push(`      ${lt.archVar}.cols.__hostDirty${w}[__cr] = 0;`);
      }
      lines.push(`      ${lt.archVar}.cols.__state[__cr] = 1;`);
      lines.push(`      ${lt.name}_hasLifecycle = true;`);
      lines.push(`    }`);
      if (lt.hasListIndex) {
        lines.push(`    if (__batch.removed.length > 0 && __batch.order.length > 0) {`);
        lines.push(`      for (let __i = 0; __i < __batch.order.length; __i++) {`);
        lines.push(`        const __eid = ${lt.name}_itemToEntity.get(__batch.order[__i]);`);
        lines.push(`        if (__eid !== undefined && ${lt.archVar}.alive[__eid] !== 0) {`);
        lines.push(`          ${lt.archVar}.cols.__listIndex[${lt.archVar}.idToRow[__eid]] = __i;`);
        lines.push(`        }`);
        lines.push(`      }`);
        lines.push(`    } else if (__batch.swapped && __batch.swapped.length > 0) {`);
        lines.push(`      for (let __i = 0; __i < __batch.swapped.length; __i++) {`);
        lines.push(`        const __pair = __batch.swapped[__i];`);
        lines.push(`        const __eidA = ${lt.name}_itemToEntity.get(__pair[0]);`);
        lines.push(`        const __eidB = ${lt.name}_itemToEntity.get(__pair[1]);`);
        lines.push(`        if (__eidA !== undefined && __eidB !== undefined && ${lt.archVar}.alive[__eidA] !== 0 && ${lt.archVar}.alive[__eidB] !== 0) {`);
        lines.push(`          const __rA = ${lt.archVar}.idToRow[__eidA];`);
        lines.push(`          const __rB = ${lt.archVar}.idToRow[__eidB];`);
        lines.push(`          const __tmpIdx = ${lt.archVar}.cols.__listIndex[__rA];`);
        lines.push(`          ${lt.archVar}.cols.__listIndex[__rA] = ${lt.archVar}.cols.__listIndex[__rB];`);
        lines.push(`          ${lt.archVar}.cols.__listIndex[__rB] = __tmpIdx;`);
        lines.push(`        }`);
        lines.push(`      }`);
        lines.push(`    }`);
      }
      if (lt.hosts.some((h) => !h.parentHostCol)) {
        lines.push(`    if (__batch.swapped) {`);
        lines.push(`      for (let __i = 0; __i < __batch.swapped.length; __i++) {`);
        lines.push(`        const __pair = __batch.swapped[__i];`);
        lines.push(`        const __eidA = ${lt.name}_itemToEntity.get(__pair[0]);`);
        lines.push(`        const __eidB = ${lt.name}_itemToEntity.get(__pair[1]);`);
        lines.push(`        if (__eidA !== undefined && __eidB !== undefined && ${lt.archVar}.alive[__eidA] !== 0 && ${lt.archVar}.alive[__eidB] !== 0) {`);
        lines.push(`          ${lt.name}_pendingSwaps.push(__eidA, __eidB);`);
        lines.push(`          ${lt.name}_hasLifecycle = true;`);
        lines.push(`        }`);
        lines.push(`      }`);
        lines.push(`    }`);
      }
      lines.push(`  }`);
    }
    lines.push(`});`);
    lines.push("");
  }

  // Helpers for committed host-prop diff & write
  function emitCommittedDiff(
    table: TableSpec,
    meta: DynamicHostPropMeta,
    valExpr: string,
  ): string {
    const colAcc = `${table.archVar}.cols.${meta.committedColName}[__r]`;
    if (meta.isBoolCommitted) {
      return `(${colAcc} !== 0) !== (${valExpr})`;
    }
    if (
      meta.committedColType === "ref" ||
      meta.committedColType === "f32" ||
      meta.committedColType === "f64"
    ) {
      return `!Object.is(${colAcc}, ${valExpr})`;
    }
    return `${colAcc} !== ${valExpr}`;
  }

  function emitCommittedWrite(
    table: TableSpec,
    meta: DynamicHostPropMeta,
    valExpr: string,
  ): string {
    const colAcc = `${table.archVar}.cols.${meta.committedColName}[__r]`;
    if (meta.isBoolCommitted) {
      return `${colAcc} = (${valExpr}) ? 1 : 0;`;
    }
    return `${colAcc} = ${valExpr};`;
  }

  // Helper: emit host creation lines
  function emitHostCreate(
    table: TableSpec,
    h: FlattenedHost,
    mode: "mount" | "commit",
    indent: string,
    batchVar?: string,
  ): string[] {
    const out: string[] = [];
    if (h.guard) {
      const gCol = branchGenCol(h.guard.branchId, h.guard.state);
      out.push(
        `${indent}const __myGen_${h.guard.branchId} = ${table.archVar}.cols.${gCol}[__r];`,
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
        `${indent}const ${varName} = ${targetT.archVar}.idToRow[${table.archVar}.cols.${fkCol}[__r]];`,
      );
      declaredAncestorRows.set(depth, varName);
      return varName;
    };
    if (h.parentHostCol) {
      parentArg = `${table.archVar}.cols.${h.parentHostCol}[__r]`;
    } else if (table.isLoop) {
      let cur: typeof table = table;
      let depth = 0;
      while (cur.isLoop && cur.parentTableIdx !== undefined) {
        depth++;
        const pTable = tables[cur.parentTableIdx];
        if (cur.parentHostCol) {
          const rowVar = ensureAncestorRow(depth);
          parentArg = `${rowVar} >= 0 ? ${pTable.archVar}.cols.${cur.parentHostCol}[${rowVar}] : undefined`;
          break;
        }
        cur = pTable;
      }
    }
    if (mode === "commit" && h.nextSiblingHostCol) {
      beforeArg = `${table.archVar}.cols.${h.nextSiblingHostCol}[__r]`;
    } else if (mode === "commit" && table.isLoop && !h.parentHostCol) {
      let cur: typeof table = table;
      let depth = 0;
      while (cur.isLoop && cur.parentTableIdx !== undefined) {
        depth++;
        const pTable = tables[cur.parentTableIdx];
        if (cur.anchorHostCol) {
          const rowVar = ensureAncestorRow(depth);
          beforeArg = `${rowVar} >= 0 ? ${pTable.archVar}.cols.${cur.anchorHostCol}[${rowVar}] : null`;
          break;
        }
        if (cur.parentHostCol) break;
        cur = pTable;
      }
    }

    const tmpl = hostTemplatesByRootKey.get(`${table.index}:${h.colName}`);
    if (tmpl) {
      const inst = backend.emitInstantiateTemplate!(backendCtx, tmpl, "__h", indent);
      out.push(...inst.lines);
      const clearWordMasks = new Map<string, number>();

      for (const ns of tmpl.nodes) {
        if (ns.slot < 0) continue;
        const nodeExpr = inst.slotExprs[ns.slot];
        for (const p of ns.runtimeProps) {
          const expr = mode === "mount" ? p.mountCode : p.sysCode;
          if (p.dynamicMeta) {
            const vName = `__v${p.dynamicMeta.propIdx}`;
            out.push(`${indent}const ${vName} = ${expr};`);
            out.push(`${indent}${emitCommittedWrite(table, p.dynamicMeta, vName)}`);
            out.push(
              `${indent}${backend.emitSetProp(backendCtx, {
                hostExpr: nodeExpr,
                tag: ns.host.tag,
                propName: p.propName,
                valueExpr: vName,
                isEvent: p.isEvent,
                phase: "mount",
              })}`,
            );
            clearWordMasks.set(
              p.dynamicMeta.dirtyColName,
              (clearWordMasks.get(p.dynamicMeta.dirtyColName) ?? 0) | p.dynamicMeta.bitMask,
            );
          } else {
            out.push(
              `${indent}${backend.emitSetProp(backendCtx, {
                hostExpr: nodeExpr,
                tag: ns.host.tag,
                propName: p.propName,
                valueExpr: expr,
                isEvent: p.isEvent,
                phase: "mount",
              })}`,
            );
          }
        }
        if (ns.needsCol) {
          out.push(`${indent}${table.archVar}.cols.${ns.host.colName}[__r] = ${nodeExpr};`);
        }
      }

      for (const [dCol, mask] of clearWordMasks) {
        out.push(`${indent}${table.archVar}.cols.${dCol}[__r] &= ~${mask};`);
      }
      out.push(
        ...backend.emitInsertHost!(
          backendCtx,
          "__h",
          parentArg,
          beforeArg,
          indent,
          batchVar,
        ),
      );
      return out;
    }

    out.push(
      ...backend.emitCreateHost(backendCtx, {
        targetVar: "__h",
        tag: h.tag,
        parentExpr: parentArg,
        beforeExpr: beforeArg,
        indent,
        batchVar,
      }),
    );
    const clearWordMasks = new Map<string, number>();
    for (const p of h.props) {
      const expr = mode === "mount" ? p.mountCode : p.sysCode;
      if (p.dynamicMeta) {
        const vName = `__v${p.dynamicMeta.propIdx}`;
        out.push(`${indent}const ${vName} = ${expr};`);
        out.push(`${indent}${emitCommittedWrite(table, p.dynamicMeta, vName)}`);
        out.push(
          `${indent}${backend.emitSetProp(backendCtx, {
            hostExpr: "__h",
            tag: h.tag,
            propName: p.propName,
            valueExpr: vName,
            isEvent: p.isEvent,
            phase: "mount",
          })}`,
        );
        clearWordMasks.set(
          p.dynamicMeta.dirtyColName,
          (clearWordMasks.get(p.dynamicMeta.dirtyColName) ?? 0) | p.dynamicMeta.bitMask,
        );
      } else {
        out.push(
          `${indent}${backend.emitSetProp(backendCtx, {
            hostExpr: "__h",
            tag: h.tag,
            propName: p.propName,
            valueExpr: expr,
            isEvent: p.isEvent,
            phase: "mount",
          })}`,
        );
      }
    }
    for (const [dCol, mask] of clearWordMasks) {
      out.push(`${indent}${table.archVar}.cols.${dCol}[__r] &= ~${mask};`);
    }
    out.push(`${indent}${table.archVar}.cols.${h.colName}[__r] = __h;`);
    return out;
  }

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
      for (const m of step.sysCode.matchAll(/\b__sm(\d+)\b/g)) {
        inlineStagedWords.add(Number(m[1]));
      }
    }
    const viewMaskWords = new Set<number>();
    for (const step of seg.hookSteps) {
      if (step.kind === "memo" && step.colName && t.subscribed.has(step.colName)) {
        const bit = tableColBits.get(t.index)?.get(step.colName);
        if (bit) viewMaskWords.add(bit.wordIdx);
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
      for (const copyLine of emitAncestorIdCopies(t, ownerTable, "__cr", "__pr", "          ")) {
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
              if (st.hookStep.sysCode.includes("__dirty")) steadyUsesDirty = true;
              for (const m of st.hookStep.sysCode.matchAll(/\b__sm(\d+)\b/g)) {
                steadyInlineStagedWords.add(Number(m[1]));
              }
            } else if (st.kind === "memo" && st.hookStep?.colName && t.subscribed.has(st.hookStep.colName)) {
              const bit = tableColBits.get(t.index)?.get(st.hookStep.colName);
              if (bit) {
                steadyViewMaskWords.add(bit.wordIdx);
                if (!useSparseGroupDispatch) {
                  steadyLocalDeltaKeys.set(`${t.index}:${bit.wordIdx}`, {
                    tableIdx: t.index,
                    wordIdx: bit.wordIdx,
                  });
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
              if (st.kind === "effect" && st.hookStep && /\b__sm\d+\b/.test(st.hookStep.sysCode)) {
                gHasSelfInlineWrite = true;
              } else if (st.kind === "memo" && st.hookStep?.colName && t.subscribed.has(st.hookStep.colName)) {
                const bit = tableColBits.get(t.index)!.get(st.hookStep.colName)!;
                gSubMemoBits.push({ wordIdx: bit.wordIdx, bitMask: bit.bitMask });
              }
            }
          }
          const gHasSinkDirty = sinkDirtyMerged.size > 0;
          const wrapEffects = nonSinkSteps.length > 1 || gUsesId;
          const rowDiff = emitDepDiff(g.deps, t.index);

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
            lines.push(...finalGroupBody);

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
      for (const copyLine of emitAncestorIdCopies(childT, t, "__cr", "__r", "            ")) {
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
      const cond = emitDepDiff(step.deps, t.index, opDepMasks);
      const isSub = t.subscribed.has(step.colName!);
      sysLoopLines.push(`${indent}if (${cond}) {`);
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
      sysLoopLines.push(`${indent}}`);
    };

    // Case B: Surviving row (__st === 2)
    // 1. Run unguarded views & triggers first (parent runs before evaluating child branches)
    for (const step of seg.hookSteps) {
      if (step.guard) continue;
      if (step.kind === "memo") {
        emitMemoUpdate(step, "    ");
      } else {
        const cond = emitDepDiff(step.deps, t.index, opDepMasks);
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
        const cond = emitDepDiff(step.deps, t.index, opDepMasks);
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
          const cond = emitDepDiff(p.deps, t.index, opDepMasks);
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

  // 5. Stage 4a: registerSink (Convergent External Sink Projection: drain pendingRemoveHosts + O(1) skip + committed dedup)
  const emittedPendingHostDrain = new Set<number>();
  for (const seg of segments) {
    const t = tables[seg.tableIdx];
    const hasPendingDrain =
      Boolean(tableHasGuardedHosts.get(t.index)) && !emittedPendingHostDrain.has(t.index);
    if (seg.hosts.length === 0 && !hasPendingDrain) continue;
    if (hasPendingDrain) emittedPendingHostDrain.add(t.index);

    const dName = `__dispose_sink_${seg.index}`;
    disposeNames.push(dName);

    const segTracksHostDirty = Boolean(segHasDynamicHostProps.get(seg.index));

    lines.push(`const ${dName} = registerSink(() => {`);
    if (hasPendingDrain) {
      lines.push(`  if (${t.name}_pendingRemoveHosts.length > 0) {`);
      lines.push(`    for (let __i = 0; __i < ${t.name}_pendingRemoveHosts.length; __i++) {`);
      lines.push(`      ${backend.emitRemoveHost(backendCtx, `${t.name}_pendingRemoveHosts[__i]`)}`);
      lines.push(`    }`);
      lines.push(`    ${t.name}_pendingRemoveHosts.length = 0;`);
      lines.push(`  }`);
    }
    if (seg.hosts.length === 0) {
      lines.push(`});`);
      lines.push("");
      continue;
    }
    lines.push(`  const count = ${t.archVar}.count;`);
    lines.push(`  if (count === 0) return;`);
    if (segTracksHostDirty) {
      lines.push(`  if (!${t.name}_hasLifecycle && !${seg.name}_hasHostDirty) return;`);
      lines.push(`  ${seg.name}_hasHostDirty = false;`);
    } else {
      lines.push(`  if (!${t.name}_hasLifecycle) return;`);
    }
    const emitDynamicPropCommits = (
      targetLines: string[],
      h: FlattenedHost,
      indent: string,
    ) => {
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

        if (singleBitWord && propsInWord.length === 1) {
          const p = propsInWord[0];
          const m = p.dynamicMeta!;
          const vVar = `__v${m.propIdx}`;
          targetLines.push(`${indent}if (${t.archVar}.cols.${dCol}[__r] !== 0) {`);
          targetLines.push(`${indent}  ${t.archVar}.cols.${dCol}[__r] = 0;`);
          targetLines.push(`${indent}  const ${vVar} = ${p.sysCode};`);
          targetLines.push(
            `${indent}  if (${emitCommittedDiff(t, m, vVar)}) { ${emitCommittedWrite(t, m, vVar)} ${backend.emitSetProp(backendCtx, { hostExpr: `${t.archVar}.cols.${h.colName}[__r]`, tag: h.tag, propName: p.propName, valueExpr: vVar, isEvent: p.isEvent, phase: "update" })} }`,
          );
          targetLines.push(`${indent}}`);
          continue;
        }

        const hdVar = `__hd_${h.colName}_${dCol}`;
        targetLines.push(
          exclusiveHost
            ? `${indent}const ${hdVar} = ${t.archVar}.cols.${dCol}[__r];`
            : `${indent}const ${hdVar} = ${t.archVar}.cols.${dCol}[__r] & ${hostMask};`,
        );
        targetLines.push(`${indent}if (${hdVar} !== 0) {`);
        targetLines.push(
          exclusiveHost
            ? `${indent}  ${t.archVar}.cols.${dCol}[__r] = 0;`
            : `${indent}  ${t.archVar}.cols.${dCol}[__r] &= ~${hostMask};`,
        );
        for (const p of propsInWord) {
          const m = p.dynamicMeta!;
          const vVar = `__v${m.propIdx}`;
          targetLines.push(`${indent}  if ((${hdVar} & ${m.bitMask}) !== 0) {`);
          targetLines.push(`${indent}    const ${vVar} = ${p.sysCode};`);
          targetLines.push(
            `${indent}    if (${emitCommittedDiff(t, m, vVar)}) { ${emitCommittedWrite(t, m, vVar)} ${backend.emitSetProp(backendCtx, { hostExpr: `${t.archVar}.cols.${h.colName}[__r]`, tag: h.tag, propName: p.propName, valueExpr: vVar, isEvent: p.isEvent, phase: "update" })} }`,
          );
          targetLines.push(`${indent}  }`);
        }
        targetLines.push(`${indent}}`);
      }
    };

    // Fast steady-state commit path when !hasLifecycle and all dynamic hosts are unguarded!
    const allSegHostsUnguarded = seg.hosts.every((h) => !h.guard);
    const useSinkSel = segHasSinkSel(seg);
    if (segTracksHostDirty && allSegHostsUnguarded) {
      const fastCommitBody: string[] = [];
      fastCommitBody.push(`    for (let __r = 0; __r < count; __r++) {`);
      for (const h of seg.hosts) {
        if (h.props.some((p) => Boolean(p.dynamicMeta))) {
          emitDynamicPropCommits(fastCommitBody, h, "      ");
        }
      }
      fastCommitBody.push(`    }`);
      const hoistedFast = hoistLoopAccesses(fastCommitBody, "    ");
      lines.push(`  if (!${t.name}_hasLifecycle) {`);
      if (useSinkSel) {
        const sparseCommitBody: string[] = [];
        sparseCommitBody.push(`      for (let __si = 0; __si < __sCnt; __si++) {`);
        sparseCommitBody.push(`        const __r = __sRows[__si];`);
        for (const h of seg.hosts) {
          if (h.props.some((p) => Boolean(p.dynamicMeta))) {
            emitDynamicPropCommits(sparseCommitBody, h, "        ");
          }
        }
        sparseCommitBody.push(`      }`);
        const hoistedSparse = hoistLoopAccesses(sparseCommitBody, "      ");
        lines.push(`    if (!${seg.name}_sinkSel.all) {`);
        lines.push(`      const __sRows = ${seg.name}_sinkSel.rows;`);
        lines.push(`      const __sCnt = ${seg.name}_sinkSel.count;`);
        lines.push(...hoistedSparse.decls);
        lines.push(...hoistedSparse.body);
        lines.push(`      ${seg.name}_sinkSel.clear();`);
        lines.push(`      return;`);
        lines.push(`    }`);
      }
      lines.push(...hoistedFast.decls);
      lines.push(...hoistedFast.body);
      if (useSinkSel) {
        lines.push(`    ${seg.name}_sinkSel.clear();`);
      }
      lines.push(`    return;`);
      lines.push(`  }`);
    }

    lines.push(`  const cols = ${t.archVar}.cols;`);
    lines.push(`  const col___state = cols.__state;`);
    const commitNeedsId = seg.hosts.some((h) =>
      h.props.some((p) => p.sysCode.includes("__id") || p.sysCode.includes("__myGen")),
    );
    if (commitNeedsId) {
      lines.push(`  const __rowToId = ${t.archVar}.rowToId;`);
      lines.push(`  const __gen = ${t.archVar}.gen;`);
    }
    const clearMeta =
      seg.index === t.segmentIndices[0]
        ? tableClearContainerMeta.get(t.index)
        : undefined;
    if (clearMeta) {
      const pTable = tables[clearMeta.parentTableIdx];
      const rCol0 = clearMeta.rootHostCols[0];
      lines.push(`  let __clearedAll = false;`);
      lines.push(`  if (${pTable.archVar}.count === 1) {`);
      lines.push(`    let __hasDel = false;`);
      lines.push(`    let __allMountedDel = true;`);
      lines.push(`    for (let __r = 0; __r < count; __r++) {`);
      lines.push(`      if (col___state[__r] === 3) { __hasDel = true; }`);
      lines.push(`      else if (cols.${rCol0}[__r] !== null) { __allMountedDel = false; break; }`);
      lines.push(`    }`);
      lines.push(`    if (__hasDel && __allMountedDel) {`);
      lines.push(`      const __pHost = ${pTable.archVar}.cols.${clearMeta.parentHostCol}[0];`);
      lines.push(`      if (__pHost !== null) { ${backend.emitClearChildren!(backendCtx, "__pHost")} }`);
      lines.push(`      __clearedAll = true;`);
      lines.push(`    }`);
      lines.push(`  }`);
    }
    const batchPlan =
      backend.planCommitBatch?.(backendCtx, {
        scopeId: seg.name,
        isLoop: t.isLoop,
        hasDynamicOrder: Boolean(tableHasGuardedHosts.get(t.index)),
      }) ?? null;
    if (batchPlan) {
      lines.push(...batchPlan.beforeLoop);
    }
    const commitLoopLines: string[] = [];
    commitLoopLines.push(`  for (let __r = 0; __r < count; __r++) {`);
    if (commitNeedsId) {
      commitLoopLines.push(`    const __id = __rowToId[__r];`);
      commitLoopLines.push(`    const __myGen = __gen[__id];`);
    }
    commitLoopLines.push(`    if (col___state[__r] === 3) {`);
    if (clearMeta) {
      commitLoopLines.push(`      if (!__clearedAll) {`);
    }
    const delIndent = clearMeta ? "        " : "      ";
    if (batchPlan?.flushStmt) {
      commitLoopLines.push(`${delIndent}${batchPlan.flushStmt}`);
    }
    for (const h of seg.hosts) {
      if (!hostHasTableCol(t.index, h.colName)) continue;
      if (useTemplateFeature && hostTemplateMemberToRootKey.has(`${t.index}:${h.colName}`)) {
        commitLoopLines.push(`${delIndent}${t.archVar}.cols.${h.colName}[__r] = null;`);
      } else {
        commitLoopLines.push(`${delIndent}if (${t.archVar}.cols.${h.colName}[__r] !== null) { ${backend.emitRemoveHost(backendCtx, `${t.archVar}.cols.${h.colName}[__r]`)} ${t.archVar}.cols.${h.colName}[__r] = null; }`);
      }
    }
    if (clearMeta) {
      commitLoopLines.push(`      }`);
    }
    commitLoopLines.push(`      continue;`);
    commitLoopLines.push(`    }`);

    for (const h of seg.hosts) {
      const isTmplMember =
        useTemplateFeature && hostTemplateMemberToRootKey.has(`${t.index}:${h.colName}`);
      if (isTmplMember) {
        if (h.props.some((p) => Boolean(p.dynamicMeta))) {
          commitLoopLines.push(`    if (${t.archVar}.cols.${h.colName}[__r] !== null) {`);
          emitDynamicPropCommits(commitLoopLines, h, "      ");
          commitLoopLines.push(`    }`);
        }
        continue;
      }
      if (!h.guard) {
        commitLoopLines.push(`    if (${t.archVar}.cols.${h.colName}[__r] === null) {`);
        commitLoopLines.push(...emitHostCreate(t, h, "commit", "      ", batchPlan?.batchVar));
        if (h.props.some((p) => Boolean(p.dynamicMeta))) {
          commitLoopLines.push(`    } else {`);
          emitDynamicPropCommits(commitLoopLines, h, "      ");
        }
        commitLoopLines.push(`    }`);
      } else {
        const brId = h.guard.branchId;
        const st = h.guard.state;
        const tmplForRoot = hostTemplatesByRootKey.get(`${t.index}:${h.colName}`);
        commitLoopLines.push(`    if (cols.${brId}[__r] === ${st}) {`);
        commitLoopLines.push(`      if (${t.archVar}.cols.${h.colName}[__r] === null) {`);
        commitLoopLines.push(...emitHostCreate(t, h, "commit", "        ", batchPlan?.batchVar));
        if (h.props.some((p) => Boolean(p.dynamicMeta))) {
          commitLoopLines.push(`      } else {`);
          emitDynamicPropCommits(commitLoopLines, h, "        ");
        }
        commitLoopLines.push(`      }`);
        commitLoopLines.push(`    } else if (${t.archVar}.cols.${h.colName}[__r] !== null) {`);
        if (batchPlan?.flushStmt) {
          commitLoopLines.push(`      ${batchPlan.flushStmt}`);
        }
        commitLoopLines.push(`      ${backend.emitRemoveHost(backendCtx, `${t.archVar}.cols.${h.colName}[__r]`)}`);
        commitLoopLines.push(`      ${t.archVar}.cols.${h.colName}[__r] = null;`);
        if (tmplForRoot) {
          for (const ns of tmplForRoot.nodes) {
            if (ns.host.colName !== h.colName && ns.needsCol) {
              commitLoopLines.push(`      ${t.archVar}.cols.${ns.host.colName}[__r] = null;`);
            }
          }
        }
        commitLoopLines.push(`    }`);
      }
    }

    commitLoopLines.push(`  }`);
    const hoistedCommit = hoistLoopAccesses(commitLoopLines);
    lines.push(...hoistedCommit.decls);
    lines.push(...hoistedCommit.body);
    if (batchPlan) {
      lines.push(...batchPlan.afterLoop);
    }
    if (useSinkSel) {
      lines.push(`  ${seg.name}_sinkSel.clear();`);
    }
    const topLevelSwapHosts =
      t.isLoop && seg.index === t.segmentIndices[0] && backend.emitSwapHosts
        ? t.hosts.filter((h) => !h.parentHostCol)
        : [];
    if (topLevelSwapHosts.length > 0) {
      lines.push(`  if (${t.name}_pendingSwaps.length > 0) {`);
      lines.push(`    for (let __i = 0; __i < ${t.name}_pendingSwaps.length; __i += 2) {`);
      lines.push(`      const __eA = ${t.name}_pendingSwaps[__i];`);
      lines.push(`      const __eB = ${t.name}_pendingSwaps[__i + 1];`);
      lines.push(`      if (${t.archVar}.alive[__eA] !== 0 && ${t.archVar}.alive[__eB] !== 0) {`);
      lines.push(`        const __rA = ${t.archVar}.idToRow[__eA];`);
      lines.push(`        const __rB = ${t.archVar}.idToRow[__eB];`);
      lines.push(`        if (cols.__state[__rA] === 2 && cols.__state[__rB] === 2) {`);
      for (const h of topLevelSwapHosts) {
        lines.push(`          if (cols.${h.colName}[__rA] !== null && cols.${h.colName}[__rB] !== null) ${backend.emitSwapHosts!(backendCtx, `cols.${h.colName}[__rA]`, `cols.${h.colName}[__rB]`)}`);
      }
      lines.push(`        }`);
      lines.push(`      }`);
      lines.push(`    }`);
      lines.push(`    ${t.name}_pendingSwaps.length = 0;`);
      lines.push(`  }`);
    }
    lines.push(`});`);
    lines.push("");
  }

  // 6. Stage 4b: registerFinalizer (in exact operator segment order, zero-closure LIFO dispose, O(1) skip when idle!)
  for (const seg of segments) {
    const t = tables[seg.tableIdx];
    if (seg.resources.length === 0) continue;
    const dName = `__dispose_finalizer_${seg.index}`;
    disposeNames.push(dName);

    const hasPendingResources = Boolean(segHasGuardedResources.get(seg.index));

    lines.push(`const ${dName} = registerFinalizer(() => {`);
    if (hasPendingResources) {
      const guardedInSeg = seg.resources.filter((r) => Boolean(r.guard));
      lines.push(`  if (${seg.name}_pendingResources.length > 0) {`);
      lines.push(`    for (let __i = 0; __i < ${seg.name}_pendingResources.length; __i += 3) {`);
      lines.push(`      const __resIdx = ${seg.name}_pendingResources[__i];`);
      lines.push(`      const __r = ${seg.name}_pendingResources[__i + 1];`);
      lines.push(`      const __resVal = ${seg.name}_pendingResources[__i + 2];`);
      for (let gi = 0; gi < guardedInSeg.length; gi++) {
        const r = guardedInSeg[gi];
        const kw = gi === 0 ? "if" : "} else if";
        lines.push(`      ${kw} (__resIdx === ${r.resIdx}) {`);
        if (r.disposeUsesId) {
          lines.push(`        const __id = ${t.archVar}.rowToId[__r];`);
        }
        if (r.disposeParam) {
          lines.push(`        const ${r.disposeParam} = __resVal;`);
        }
        lines.push(`        ${r.disposeCode}`);
      }
      lines.push(`      }`);
      lines.push(`    }`);
      lines.push(`    ${seg.name}_pendingResources.length = 0;`);
      lines.push(`  }`);
    }
    lines.push(`  if (!${t.name}_hasLifecycle) return;`);
    lines.push(`  const count = ${t.archVar}.count;`);
    lines.push(`  const cols = ${t.archVar}.cols;`);
    const anyDisposeUsesId = seg.resources.some((r) => r.disposeUsesId);
    lines.push(`  for (let __r = 0; __r < count; __r++) {`);
    lines.push(`    if (cols.__state[__r] !== 3) continue;`);
    if (anyDisposeUsesId) {
      lines.push(`    const __id = ${t.archVar}.rowToId[__r];`);
    }
    for (let ri = seg.resources.length - 1; ri >= 0; ri--) {
      const r = seg.resources[ri];
      const w = Math.floor(r.resIdx / 30);
      const bit = 1 << (r.resIdx % 30);
      lines.push(`    if (cols.__resAlive${w}[__r] & ${bit}) {`);
      lines.push(`      cols.__resAlive${w}[__r] &= ~${bit};`);
      lines.push(`      const __resVal = cols.${r.colName}[__r]; cols.${r.colName}[__r] = null;`);
      lines.push(`      {`);
      if (r.disposeParam) {
        lines.push(`        const ${r.disposeParam} = __resVal;`);
      }
      lines.push(`        ${r.disposeCode}`);
      lines.push(`      }`);
      lines.push(`    }`);
    }
    lines.push(`  }`);
    lines.push(`});`);
    lines.push("");
  }

  // 7. Stage 4c: registerCompact (Swap-Delete physical compaction, O(1) skip when no lifecycle!)
  for (const t of tables) {
    const dName = `__dispose_compact_${t.index}`;
    disposeNames.push(dName);
    lines.push(`const ${dName} = registerCompact(() => {`);
    lines.push(`  if (!${t.name}_hasLifecycle) return;`);
    lines.push(`  ${t.name}_hasLifecycle = false;`);
    lines.push(`  const cols = ${t.archVar}.cols;`);
    lines.push(`  let toFree = null;`);
    lines.push(`  const __stCol = cols.__state;`);
    lines.push(`  const __cnt = ${t.archVar}.count;`);
    lines.push(`  for (let __r = 0; __r < __cnt; __r++) {`);
    lines.push(`    if (__stCol[__r] === 3) {`);
    lines.push(`      if (toFree === null) toFree = [];`);
    lines.push(`      toFree.push(${t.archVar}.rowToId[__r]);`);
    lines.push(`    }`);
    lines.push(`  }`);
    lines.push(`  if (toFree !== null) {`);
    lines.push(`    if (toFree.length === __cnt) {`);
    lines.push(`      ${t.archVar}.reset();`);
    if (t.isLoop) {
      lines.push(`      ${t.name}_itemToEntity.clear();`);
    }
    lines.push(`    } else {`);
    lines.push(`      for (let i = 0; i < toFree.length; i++) {`);
    if (t.isLoop) {
      lines.push(`        const __fid = toFree[i];`);
      lines.push(`        const __fr = ${t.archVar}.idToRow[__fid];`);
      lines.push(`        const __itemId = cols.__listItemId[__fr];`);
      lines.push(`        if (${t.name}_itemToEntity.get(__itemId) === __fid) ${t.name}_itemToEntity.delete(__itemId);`);
      lines.push(`        ${t.archVar}.free(__fid);`);
    } else {
      lines.push(`        ${t.archVar}.free(toFree[i]);`);
    }
    lines.push(`      }`);
    lines.push(`    }`);
    if (tableHasRowSel(t)) {
      lines.push(`    ${t.name}_deltaSel.markAll();`);
    }
    lines.push(`  }`);
    if (t.branches.length > 0) {
      lines.push(`  const __postCnt = ${t.archVar}.count;`);
      for (const br of t.branches) {
        lines.push(`  for (let __r = 0; __r < __postCnt; __r++) cols.${br.id}__prev[__r] = cols.${br.id}[__r];`);
      }
    }
    lines.push(`});`);
    lines.push("");
  }

  // 8. Mount function for entry component (synchronous initial mount in exact segment order!)
  const fnArgs = rootComp.propsParam ? rootComp.propsParam : "";
  lines.push(`export function ${rootComp.name}(${fnArgs}) {`);
  lines.push(`  const __rootId = ${rootTable.archVar}.alloc();`);
  lines.push(`  const __rootRow = ${rootTable.archVar}.idToRow[__rootId];`);
  lines.push(`  const __rootGen = ${rootTable.archVar}.gen[__rootId];`);
  for (let w = 0; w < (tableDirtyWords.get(rootTable.index) ?? 0); w++) {
    lines.push(`  ${rootTable.archVar}.cols.__hostDirty${w}[__rootRow] = 0;`);
  }
  if (rootComp.propsParam) {
    const pPrefix = `__static_${rootComp.propsParam}$`;
    for (const colName of rootTable.staticCols) {
      if (colName.startsWith(pPrefix)) {
        const propKey = colName.slice(pPrefix.length);
        lines.push(
          `  ${rootTable.archVar}.cols.${colName}[__rootRow] = ${rootComp.propsParam}.${propKey};`,
        );
      }
    }
  }
  lines.push(`  let __rootHost = null;`);

  // Walk segments in fixed BFS order for initial synchronous mount!
  for (const seg of segments) {
    const t = tables[seg.tableIdx];
    if (!t.isLoop) {
      lines.push(`  {`);
      lines.push(`    const __id = __rootId;`);
      lines.push(`    const __r = __rootRow;`);
      lines.push(`    const __myGen = __rootGen;`);
      lines.push(`    const cols = ${t.archVar}.cols;`);
      for (const l of seg.initLines) lines.push(`    ${l}`);
      for (const bid of seg.branchIds) {
        const br = t.branches.find((b) => b.id === bid)!;
        const pCond = emitGuardCondition(t, br.parentGuard);
        lines.push(
          `    cols.${br.id}[__r] = (${pCond}) ? ((${br.testMountExpr}) ? 1 : ${br.hasAlternate ? 2 : 0}) : 0;`,
        );
        lines.push(`    cols.${br.id}__prev[__r] = cols.${br.id}[__r];`);
        const bInit = seg.branchInitLines.get(bid);
        if (bInit && bInit.then.length > 0) {
          lines.push(`    if (cols.${br.id}[__r] === 1) {`);
          for (const l of bInit.then) lines.push(`      ${l}`);
          lines.push(`    }`);
        }
        if (bInit && bInit.else.length > 0) {
          lines.push(`    if (cols.${br.id}[__r] === 2) {`);
          for (const l of bInit.else) lines.push(`      ${l}`);
          lines.push(`    }`);
        }
      }
      for (const h of seg.hosts) {
        if (useTemplateFeature && hostTemplateMemberToRootKey.has(`${t.index}:${h.colName}`)) continue;
        if (!h.guard) {
          lines.push(`    {`);
          lines.push(...emitHostCreate(t, h, "mount", "      "));
          lines.push(`      if (__rootHost === null) __rootHost = ${t.archVar}.cols.${h.colName}[__r];`);
          lines.push(`    }`);
        } else {
          lines.push(`    if (cols.${h.guard.branchId}[__r] === ${h.guard.state}) {`);
          lines.push(...emitHostCreate(t, h, "mount", "      "));
          lines.push(`    } else {`);
          lines.push(`      cols.${h.colName}[__r] = null;`);
          lines.push(`    }`);
        }
      }
      lines.push(`  }`);
    } else {
      const isFirstSegOfTable = t.segmentIndices[0] === seg.index;
      const isLastSegOfTable =
        t.segmentIndices[t.segmentIndices.length - 1] === seg.index;
      const ownerTable = tables[t.listOwnerTableIdx!];

      if (isFirstSegOfTable) {
        // Allocate initial entities for every alive parent row (respecting optional loopGuard)
        lines.push(`  for (let __pr = 0; __pr < ${ownerTable.archVar}.count; __pr++) {`);
        if (t.loopGuard) {
          lines.push(
            `    if (${ownerTable.archVar}.cols.${t.loopGuard.branchId}[__pr] !== ${t.loopGuard.state}) continue;`,
          );
        }
        lines.push(`    const __pid = ${ownerTable.archVar}.rowToId[__pr];`);
        lines.push(`    const __lst = ${ownerTable.archVar}.cols.${t.listColName}[__pr];`);
        lines.push(`    if (!__lst) continue;`);
        if (t.hasListIndex) {
          lines.push(`    let __idx = 0;`);
        }
        lines.push(`    for (const __item of __lst) {`);
        lines.push(`      const __id = ${t.archVar}.alloc();`);
        lines.push(`      const __r = ${t.archVar}.idToRow[__id];`);
        lines.push(`      ${t.name}_itemToEntity.set(__item.id, __id);`);
        lines.push(`      ${t.archVar}.cols.__parentId[__r] = __pid;`);
        for (const copyLine of emitAncestorIdCopies(t, ownerTable, "__r", "__pr", "      ")) {
          lines.push(copyLine);
        }
        lines.push(`      ${t.archVar}.cols.__listItemId[__r] = __item.id;`);
        if (t.hasListIndex) {
          lines.push(`      ${t.archVar}.cols.__listIndex[__r] = __idx++;`);
        }
        for (const f of t.itemFields ?? []) {
          const coerced = coerceExpr(f.type, `__item.${f.name}`);
          lines.push(`      ${t.archVar}.cols.__item_${f.name}[__r] = ${coerced};`);
        }
        for (let w = 0; w < (tableDirtyWords.get(t.index) ?? 0); w++) {
          lines.push(`      ${t.archVar}.cols.__hostDirty${w}[__r] = 0;`);
        }
        lines.push(`      ${t.archVar}.cols.__state[__r] = 1;`);
        lines.push(`    }`);
        lines.push(`  }`);
      }

      // Run this segment's init & host creation for all rows of this loop table
      lines.push(`  for (let __r = 0; __r < ${t.archVar}.count; __r++) {`);
      lines.push(`    const __id = ${t.archVar}.rowToId[__r];`);
      lines.push(`    const __myGen = ${t.archVar}.gen[__id];`);
      lines.push(`    const cols = ${t.archVar}.cols;`);
      for (const l of seg.initLines) lines.push(`    ${l}`);
      for (const bid of seg.branchIds) {
        const br = t.branches.find((b) => b.id === bid)!;
        const pCond = emitGuardCondition(t, br.parentGuard);
        lines.push(
          `    cols.${br.id}[__r] = (${pCond}) ? ((${br.testMountExpr}) ? 1 : ${br.hasAlternate ? 2 : 0}) : 0;`,
        );
        lines.push(`    cols.${br.id}__prev[__r] = cols.${br.id}[__r];`);
        const bInit = seg.branchInitLines.get(bid);
        if (bInit && bInit.then.length > 0) {
          lines.push(`    if (cols.${br.id}[__r] === 1) {`);
          for (const l of bInit.then) lines.push(`      ${l}`);
          lines.push(`    }`);
        }
        if (bInit && bInit.else.length > 0) {
          lines.push(`    if (cols.${br.id}[__r] === 2) {`);
          for (const l of bInit.else) lines.push(`      ${l}`);
          lines.push(`    }`);
        }
      }
      for (const h of seg.hosts) {
        if (useTemplateFeature && hostTemplateMemberToRootKey.has(`${t.index}:${h.colName}`)) continue;
        if (!h.guard) {
          lines.push(`    {`);
          lines.push(...emitHostCreate(t, h, "mount", "      "));
          lines.push(`    }`);
        } else {
          lines.push(`    if (cols.${h.guard.branchId}[__r] === ${h.guard.state}) {`);
          lines.push(...emitHostCreate(t, h, "mount", "      "));
          lines.push(`    } else {`);
          lines.push(`      cols.${h.colName}[__r] = null;`);
          lines.push(`    }`);
        }
      }
      if (isLastSegOfTable) {
        lines.push(`    cols.__state[__r] = 2;`);
      }
      lines.push(`  }`);
    }
  }

  lines.push(`  ${rootTable.archVar}.cols.__state[__rootRow] = 2;`);
  lines.push(`  registerRootUnmount(() => ${rootComp.name}_unmount(__rootId));`);
  lines.push(`  return __rootHost;`);
  lines.push(`}`);
  lines.push("");

  // Unmount helper for root component
  lines.push(`export function ${rootComp.name}_unmount(id) {`);
  lines.push(`  if (${rootTable.archVar}.alive[id] === 0) return;`);
  lines.push(`  ${rootTable.archVar}.cols.__state[${rootTable.archVar}.idToRow[id]] = 3;`);
  lines.push(`  ${rootTable.name}_hasLifecycle = true;`);
  lines.push(`  scheduleFlush();`);
  lines.push(`}`);
  lines.push("");

  // Dispose helper
  lines.push(`export function ${rootComp.name}_dispose() {`);
  for (const d of disposeNames) lines.push(`  ${d}();`);
  for (const t of tables) {
    lines.push(`  ${t.archVar}.reset();`);
    lines.push(`  ${t.name}_hasLifecycle = false;`);
    const wordCounts = tableMaskWordCounts.get(t.index)!;
    for (let w = 0; w < wordCounts.baseWords; w++) {
      lines.push(`  ${t.name}_stagedColMask${w} = 0;`);
    }
    for (let w = 0; w < wordCounts.totalWords; w++) {
      lines.push(`  ${t.name}_deltaColMask${w} = 0;`);
      lines.push(`  ${t.name}_prevDeltaColMask${w} = 0;`);
    }
    if (tableHasRowSel(t)) {
      lines.push(`  ${t.name}_stagedSel.clear();`);
      lines.push(`  ${t.name}_deltaSel.clear();`);
    }
    if (tableHasGuardedHosts.get(t.index)) {
      lines.push(`  ${t.name}_pendingRemoveHosts.length = 0;`);
    }
    for (const segIdx of t.segmentIndices) {
      if (segHasDynamicHostProps.get(segIdx)) {
        lines.push(`  ${segments[segIdx].name}_hasHostDirty = false;`);
        if (t.isLoop) {
          lines.push(`  ${segments[segIdx].name}_sinkSel.clear();`);
        }
      }
      if (segHasGuardedResources.get(segIdx)) {
        lines.push(`  ${segments[segIdx].name}_pendingResources.length = 0;`);
      }
    }
    if (t.isLoop) {
      lines.push(`  ${t.name}_itemToEntity.clear();`);
      if (t.hosts.some((h) => !h.parentHostCol)) {
        lines.push(`  ${t.name}_pendingSwaps.length = 0;`);
      }
    }
  }
  lines.push(`}`);

  return { code: emitter.toCode() };
}
