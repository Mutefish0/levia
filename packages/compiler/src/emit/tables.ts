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
  const { lines, tableHasRowSel } = ctx;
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

    for (const rec of t.records.values()) {
      if (t.escapedRecords.has(rec.recColName)) {
        lines.push(`function ${t.name}_read_${rec.recColName}(row) {`);
        lines.push(`  const _p = ${t.archVar}.cols.__rec_${rec.recColName}[row];`);
        for (const f of rec.fields) {
          const readExpr = formatColRead(
            `${t.archVar}.cols.${f.colName}[row]`,
            f.type,
          );
          lines.push(`  _p.${f.fieldName} = ${readExpr};`);
        }
        lines.push(`  return _p;`);
        lines.push(`}`);
        lines.push("");
      }

      if (rec.isMemo) continue;

      const wordMasks = new Map<number, number>();
      for (const f of rec.fields) {
        const aMeta = t.atomics.get(f.colName)!;
        wordMasks.set(
          aMeta.wordIdx,
          (wordMasks.get(aMeta.wordIdx) ?? 0) | aMeta.bitMask,
        );
      }

      lines.push(`export function ${t.name}_set_rec_${rec.recColName}(id, myGen, rawObj) {`);
      lines.push(`  if (${t.archVar}.alive[id] === 0 || ${t.archVar}.gen[id] !== myGen) return;`);
      lines.push(`  const row = ${t.archVar}.idToRow[id];`);
      for (const f of rec.fields) {
        lines.push(
          `  ${t.archVar}.cols.${f.colName}__next[row] = ${coerceExpr(f.type, `rawObj.${f.fieldName}`)};`,
        );
      }
      for (const [wIdx, mask] of wordMasks) {
        lines.push(`  ${t.name}_stagedColMask${wIdx} |= ${mask};`);
      }
      if (useRowSelOnWrite) {
        lines.push(`  ${t.name}_stagedSel.mark(row, ${t.archVar}.count);`);
      }
      lines.push(`  scheduleFlush();`);
      lines.push(`}`);
      lines.push("");

      const argNames = rec.fields.map((_, i) => `__v${i}`);
      lines.push(
        `export function ${t.name}_set_rec_args_${rec.recColName}(id, myGen, ${argNames.join(", ")}) {`,
      );
      lines.push(`  if (${t.archVar}.alive[id] === 0 || ${t.archVar}.gen[id] !== myGen) return;`);
      lines.push(`  const row = ${t.archVar}.idToRow[id];`);
      for (let i = 0; i < rec.fields.length; i++) {
        const f = rec.fields[i];
        lines.push(
          `  ${t.archVar}.cols.${f.colName}__next[row] = ${coerceExpr(f.type, argNames[i])};`,
        );
      }
      for (const [wIdx, mask] of wordMasks) {
        lines.push(`  ${t.name}_stagedColMask${wIdx} |= ${mask};`);
      }
      if (useRowSelOnWrite) {
        lines.push(`  ${t.name}_stagedSel.mark(row, ${t.archVar}.count);`);
      }
      lines.push(`  scheduleFlush();`);
      lines.push(`}`);
      lines.push("");

      lines.push(`export function ${t.name}_update_rec_${rec.recColName}(id, myGen, fn) {`);
      lines.push(`  if (${t.archVar}.alive[id] === 0 || ${t.archVar}.gen[id] !== myGen) return;`);
      lines.push(`  const row = ${t.archVar}.idToRow[id];`);
      const stagedObjProps = rec.fields
        .map(
          (f) =>
            `${f.fieldName}: ${formatColRead(`${t.archVar}.cols.${f.colName}__next[row]`, f.type)}`,
        )
        .join(", ");
      lines.push(`  const _next = fn({ ${stagedObjProps} });`);
      for (const f of rec.fields) {
        lines.push(
          `  ${t.archVar}.cols.${f.colName}__next[row] = ${coerceExpr(f.type, `_next.${f.fieldName}`)};`,
        );
      }
      for (const [wIdx, mask] of wordMasks) {
        lines.push(`  ${t.name}_stagedColMask${wIdx} |= ${mask};`);
      }
      if (useRowSelOnWrite) {
        lines.push(`  ${t.name}_stagedSel.mark(row, ${t.archVar}.count);`);
      }
      lines.push(`  scheduleFlush();`);
      lines.push(`}`);
      lines.push("");
    }
  }
}
