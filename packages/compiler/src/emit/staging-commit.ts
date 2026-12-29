import {
  isExactInequalitySafe,
  type ColBitInfo,
  type TableSpec,
} from "../plan.js";
import type { EmitContext } from "./types.js";

export function emitStagingCommit(ctx: EmitContext): void {
  const {
    tables,
    tableColBits,
    tableMaskWordCounts,
    tableSubscribedMasks,
  } = ctx.optimized;
  const { lines, tableHasRowSel, disposeNames } = ctx;

  // 2. Stage 1: registerStagingCommit (L1 Column Bitmap + M3 Sparse Column Jump Table + M4 L2 Row Selection)
  const SPARSE_STAGE_WORD_THRESHOLD = 8;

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
}
